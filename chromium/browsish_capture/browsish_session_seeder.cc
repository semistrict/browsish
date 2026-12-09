#ifdef __clang__
#pragma clang diagnostic ignored "-Wunsafe-buffer-usage"
#endif

#include "chrome/browser/browsish/browsish_session_seeder.h"

#include <cmath>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/containers/span.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/unguessable_token.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/reload_type.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/storage_partition.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "mojo/public/cpp/bindings/self_owned_receiver.h"
#include "mojo/public/cpp/system/data_pipe.h"
#include "net/base/net_errors.h"
#include "net/cookies/canonical_cookie.h"
#include "net/cookies/cookie_constants.h"
#include "net/cookies/cookie_inclusion_status.h"
#include "net/cookies/cookie_options.h"
#include "net/cookies/cookie_partition_key.h"
#include "net/http/http_response_headers.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/url_loader_completion_status.h"
#include "services/network/public/mojom/cookie_manager.mojom.h"
#include "services/network/public/mojom/url_loader.mojom.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "ui/base/page_transition_types.h"

namespace browsish {

namespace {

constexpr base::TimeDelta kSeedTimeout = base::Seconds(50);
constexpr std::string_view kSeedHtml = "<!doctype html>";

net::CookieSameSite ParseSameSite(const std::string& raw) {
  if (raw == "no_restriction" || raw == "none" || raw == "None") {
    return net::CookieSameSite::NO_RESTRICTION;
  }
  if (raw == "lax" || raw == "Lax") {
    return net::CookieSameSite::LAX_MODE;
  }
  if (raw == "strict" || raw == "Strict") {
    return net::CookieSameSite::STRICT_MODE;
  }
  return net::CookieSameSite::UNSPECIFIED;
}

std::unique_ptr<net::CanonicalCookie> BuildCanonicalCookie(
    const base::DictValue& dict,
    const GURL& target_url,
    GURL* out_source_url) {
  const std::string* name = dict.FindString("name");
  const std::string* value = dict.FindString("value");
  if (!name || !value) {
    return nullptr;
  }

  std::string raw_domain =
      dict.FindString("domain") ? *dict.FindString("domain") : "";
  const bool host_only = dict.FindBool("hostOnly").value_or(false);
  std::string path = dict.FindString("path") ? *dict.FindString("path") : "/";
  if (path.empty() || path[0] != '/') {
    path = "/" + path;
  }
  const bool secure = dict.FindBool("secure").value_or(false);
  const bool http_only = dict.FindBool("httpOnly").value_or(false);
  const std::string same_site_str =
      dict.FindString("sameSite") ? *dict.FindString("sameSite")
                                  : "unspecified";
  const bool is_session = dict.FindBool("session").value_or(false);

  std::string url_host = raw_domain;
  if (!url_host.empty() && url_host[0] == '.') {
    url_host.erase(0, 1);
  }
  if (url_host.empty()) {
    url_host = std::string(target_url.host());
  }
  if (url_host.empty()) {
    return nullptr;
  }

  std::string formatted_host = url_host;
  if (formatted_host.find(':') != std::string::npos &&
      formatted_host.front() != '[') {
    formatted_host = "[" + formatted_host + "]";
  }

  std::string scheme =
      (secure || target_url.SchemeIsCryptographic()) ? "https" : "http";
  GURL source_url(scheme + "://" + formatted_host + path);
  if (!source_url.is_valid() || !source_url.SchemeIsHTTPOrHTTPS()) {
    return nullptr;
  }

  std::string sanitized_domain;
  if (host_only) {
    sanitized_domain = "";
  } else if (!raw_domain.empty() && raw_domain[0] == '.') {
    sanitized_domain = raw_domain;
  } else {
    sanitized_domain = "." + url_host;
  }

  const base::Time now = base::Time::Now();
  base::Time expiration;
  if (!is_session) {
    if (std::optional<double> exp_sec = dict.FindDouble("expirationDate");
        exp_sec && std::isfinite(*exp_sec) && *exp_sec > 0.0) {
      expiration = base::Time::FromSecondsSinceUnixEpoch(*exp_sec);
    }
  }

  std::optional<net::CookiePartitionKey> partition_key;
  if (const std::string* part_site = dict.FindString("partitionTopLevelSite");
      part_site && !part_site->empty()) {
    const bool has_cross_site =
        dict.FindBool("partitionHasCrossSiteAncestor").value_or(false);
    auto parsed_pk =
        net::CookiePartitionKey::FromUntrustedInput(*part_site, has_cross_site);
    if (parsed_pk.has_value()) {
      partition_key = std::move(*parsed_pk);
    }
  }

  net::CookieInclusionStatus status;
  auto cookie = net::CanonicalCookie::CreateSanitizedCookie(
      source_url, *name, *value, sanitized_domain, path, now, expiration, now,
      secure, http_only, ParseSameSite(same_site_str),
      net::COOKIE_PRIORITY_DEFAULT, std::move(partition_key), &status);
  if (!cookie) {
    return nullptr;
  }
  *out_source_url = source_url;
  return cookie;
}

class NoopURLLoader final : public network::mojom::URLLoader {
 public:
  void FollowRedirect(
      network::HttpRequestHeadersUpdateParams headers_update_params,
      const std::optional<GURL>& new_url) override {}
  void SetPriority(net::RequestPriority priority,
                   int32_t intra_priority_value) override {}
};

class SeedURLLoaderRequestInterceptor final
    : public content::URLLoaderRequestInterceptor {
 public:
  explicit SeedURLLoaderRequestInterceptor(GURL seed_url)
      : seed_url_(std::move(seed_url)) {}
  ~SeedURLLoaderRequestInterceptor() override = default;

  void MaybeCreateLoader(
      const network::ResourceRequest& tentative_resource_request,
      content::BrowserContext* browser_context,
      LoaderCallback callback) override {
    if (tentative_resource_request.url != seed_url_) {
      std::move(callback).Run({});
      return;
    }

    std::move(callback).Run(base::BindOnce(
        [](const network::ResourceRequest&,
           mojo::PendingReceiver<network::mojom::URLLoader> loader_receiver,
           mojo::PendingRemote<network::mojom::URLLoaderClient> client_remote) {
          mojo::MakeSelfOwnedReceiver(std::make_unique<NoopURLLoader>(),
                                      std::move(loader_receiver));

          auto head = network::mojom::URLResponseHead::New();
          head->headers = net::HttpResponseHeaders::TryToCreate(
              "HTTP/1.1 200 OK\r\n"
              "Content-Type: text/html; charset=utf-8\r\n"
              "Cache-Control: no-store\r\n");
          head->mime_type = "text/html";
          head->charset = "utf-8";
          head->content_length = static_cast<int64_t>(kSeedHtml.size());

          mojo::ScopedDataPipeProducerHandle producer;
          mojo::ScopedDataPipeConsumerHandle consumer;
          if (mojo::CreateDataPipe(nullptr, producer, consumer) ==
              MOJO_RESULT_OK) {
            producer->WriteAllData(base::as_byte_span(kSeedHtml));
            producer.reset();
          }

          mojo::Remote<network::mojom::URLLoaderClient> client(
              std::move(client_remote));
          client->OnReceiveResponse(std::move(head), std::move(consumer),
                                    std::nullopt);
          client->OnComplete(network::URLLoaderCompletionStatus(net::OK));
        }));
  }

 private:
  GURL seed_url_;
};

// Builds the self-contained async JS IIFE that decodes Loopin's tagged
// structured-clone values and seeds localStorage, sessionStorage, and
// IndexedDB inside the committed synthetic document on the target origin.
std::string BuildStorageSeederScript(const base::DictValue& storage_data) {
  std::string data_json;
  base::JSONWriter::Write(storage_data, &data_json);

  std::string script;
  script.reserve(data_json.size() + 4096);
  script.append("(async () => {\n  const DATA = ");
  script.append(data_json);
  script.append(R"JS(;
  function b64ToBytes(b64) {
    const bin = atob(b64 || "");
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const TYPED_ARRAY_CTORS = {
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
    DataView,
  };
  if (typeof Float16Array !== "undefined") {
    TYPED_ARRAY_CTORS.Float16Array = Float16Array;
  }
  const ERROR_CTORS = {
    Error,
    EvalError,
    RangeError,
    ReferenceError,
    SyntaxError,
    TypeError,
    URIError,
  };
  function decodeValue(node) {
    if (node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(decodeValue);
    if (Object.prototype.hasOwnProperty.call(node, "$__t")) {
      switch (node.$__t) {
        case "undef":
          return undefined;
        case "num":
          if (node.v === "NaN") return NaN;
          if (node.v === "Inf") return Infinity;
          if (node.v === "-Inf") return -Infinity;
          if (node.v === "-0") return -0;
          return Number(node.v);
        case "bigint":
          return BigInt(node.v);
        case "date":
          return new Date(node.v === null || node.v === undefined ? NaN : node.v);
        case "regexp":
          return new RegExp(node.s || "", node.f || "");
        case "ab":
          return b64ToBytes(node.b64).buffer;
        case "ta": {
          const bytes = b64ToBytes(node.b64);
          const Ctor = TYPED_ARRAY_CTORS[node.ctor] || Uint8Array;
          return new Ctor(bytes.buffer);
        }
        case "blob":
          return new Blob([b64ToBytes(node.b64)], { type: node.type || "" });
        case "file":
          return new File([b64ToBytes(node.b64)], node.name || "", {
            type: node.type || "",
            lastModified: typeof node.lastModified === "number" ? node.lastModified : Date.now(),
          });
        case "map": {
          const m = new Map();
          for (const pair of node.entries || []) {
            m.set(decodeValue(pair[0]), decodeValue(pair[1]));
          }
          return m;
        }
        case "set": {
          const s = new Set();
          for (const v of node.values || []) s.add(decodeValue(v));
          return s;
        }
        case "error": {
          const Ctor = ERROR_CTORS[node.name] || Error;
          const err = new Ctor(node.message || "");
          if (typeof node.name === "string" && node.name) err.name = node.name;
          if (typeof node.stack === "string") err.stack = node.stack;
          return err;
        }
        case "obj": {
          const o = {};
          for (const pair of node.entries || []) {
            Object.defineProperty(o, pair[0], {
              value: decodeValue(pair[1]),
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          return o;
        }
        default:
          break;
      }
    }
    const out = {};
    for (const k of Object.keys(node)) {
      Object.defineProperty(out, k, {
        value: decodeValue(node[k]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }

  let lsCount = 0;
  for (const pair of DATA.localStorage || []) {
    if (Array.isArray(pair) && pair.length >= 2) {
      localStorage.setItem(String(pair[0]), String(pair[1]));
      lsCount++;
    }
  }

  let ssCount = 0;
  for (const pair of DATA.sessionStorage || []) {
    if (Array.isArray(pair) && pair.length >= 2) {
      sessionStorage.setItem(String(pair[0]), String(pair[1]));
      ssCount++;
    }
  }

  let idbCount = 0;
  for (const dbSpec of DATA.indexedDb || []) {
    if (!dbSpec || typeof dbSpec.name !== "string") continue;
    await new Promise((resolve) => {
      const del = indexedDB.deleteDatabase(dbSpec.name);
      del.onsuccess = () => resolve();
      del.onerror = () => resolve();
      del.onblocked = () => resolve();
    });

    const version = Math.max(1, Math.floor(Number(dbSpec.version) || 1));
    const stores = Array.isArray(dbSpec.stores) ? dbSpec.stores : [];

    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(dbSpec.name, version);
      req.onupgradeneeded = () => {
        const upgradeDb = req.result;
        for (const s of stores) {
          if (!s || typeof s.name !== "string") continue;
          const opts = { autoIncrement: Boolean(s.autoIncrement) };
          if (s.keyPath !== null && s.keyPath !== undefined) {
            opts.keyPath = s.keyPath;
          }
          const store = upgradeDb.createObjectStore(s.name, opts);
          for (const idx of s.indexes || []) {
            if (!idx || typeof idx.name !== "string") continue;
            store.createIndex(idx.name, idx.keyPath, {
              unique: Boolean(idx.unique),
              multiEntry: Boolean(idx.multiEntry),
            });
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("indexedDB.open failed"));
      req.onblocked = () => reject(new Error("indexedDB.open blocked"));
    });

    try {
      const nonEmptyStores = stores.filter(
        (s) => s && typeof s.name === "string" && Array.isArray(s.records) && s.records.length > 0
      );
      if (nonEmptyStores.length > 0) {
        const storeNames = nonEmptyStores.map((s) => s.name);
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeNames, "readwrite");
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
          tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
          for (const s of nonEmptyStores) {
            const store = tx.objectStore(s.name);
            const hasInlineKeyPath = s.keyPath !== null && s.keyPath !== undefined;
            for (const rec of s.records) {
              const val = decodeValue(rec.value);
              if (hasInlineKeyPath) {
                store.put(val);
              } else {
                const key = decodeValue(rec.key);
                if (key === undefined) {
                  store.put(val);
                } else {
                  store.put(val, key);
                }
              }
            }
          }
        });
      }
      idbCount++;
    } finally {
      db.close();
    }
  }

  return {
    ok: true,
    localStorage: lsCount,
    sessionStorage: ssCount,
    indexedDbDatabases: idbCount,
  };
})()
)JS");
  return script;
}

}  // namespace

class BrowsishSessionSeeder::SeedJob final
    : public content::WebContentsObserver,
      public content::DevToolsAgentHostClient {
 public:
  SeedJob(BrowsishSessionSeeder* owner,
          uint64_t job_id,
          content::WebContents* web_contents,
          base::DictValue payload,
          CompletionCallback callback)
      : content::WebContentsObserver(web_contents),
        owner_(owner),
        job_id_(job_id),
        web_contents_(web_contents),
        payload_(std::move(payload)),
        callback_(std::move(callback)) {}

  ~SeedJob() override {
    Cleanup();
  }

  void Start() {
    if (!web_contents_) {
      FinishWithError("WebContents is null");
      return;
    }

    const std::string* url_str = payload_.FindString("url");
    if (!url_str || url_str->empty()) {
      FinishWithError("Missing handoff url");
      return;
    }
    target_url_ = GURL(*url_str);
    if (!target_url_.is_valid() || !target_url_.SchemeIsHTTPOrHTTPS()) {
      FinishWithError("Invalid handoff url");
      return;
    }

    const std::string* origin_str = payload_.FindString("origin");
    origin_url_ =
        (origin_str && !origin_str->empty())
            ? GURL(*origin_str)
            : target_url_.DeprecatedGetOriginAsURL();
    if (!origin_url_.is_valid() || !origin_url_.SchemeIsHTTPOrHTTPS()) {
      FinishWithError("Invalid handoff origin");
      return;
    }

    timeout_timer_.Start(FROM_HERE, kSeedTimeout,
                         base::BindOnce(&SeedJob::OnTimeout,
                                        weak_factory_.GetWeakPtr()));

    SeedCookies();
  }

  // content::WebContentsObserver:
  void DidFinishNavigation(
      content::NavigationHandle* navigation_handle) override {
    if (stage_ != Stage::kWaitingSeedCommit || !navigation_handle ||
        !navigation_handle->IsInPrimaryMainFrame()) {
      return;
    }
    if (navigation_handle->GetURL() != seed_url_) {
      return;
    }
    UnregisterInterceptor();
    if (!navigation_handle->HasCommitted() ||
        navigation_handle->IsErrorPage()) {
      FinishWithError("Synthetic seed document failed to commit");
      return;
    }
    RunStorageSeederScript();
  }

  void WebContentsDestroyed() override {
    web_contents_ = nullptr;
    FinishWithError("Tab closed during session seeding");
  }

  // content::DevToolsAgentHostClient:
  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override {
    if (finished_) return;
    std::string_view raw(reinterpret_cast<const char*>(message.data()),
                         message.size());
    auto parsed = base::JSONReader::ReadDict(raw, base::JSON_PARSE_RFC);
    if (!parsed) return;
    std::optional<int> id = parsed->FindInt("id");
    if (!id) return;

    if (const base::DictValue* err = parsed->FindDict("error")) {
      const std::string* msg = err->FindString("message");
      ScheduleFinishWithError(
          msg ? ("DevTools error while seeding storage: " + *msg)
              : "DevTools error while seeding storage");
      return;
    }

    const base::DictValue* result = parsed->FindDict("result");
    if (*id == kCdpGetFrameTree) {
      const std::string* frame_id =
          result ? result->FindStringByDottedPath("frameTree.frame.id")
                 : nullptr;
      if (!frame_id || frame_id->empty()) {
        ScheduleFinishWithError("Could not resolve main frameId for seeding");
        return;
      }
      base::DictValue params;
      params.Set("frameId", *frame_id);
      params.Set("worldName", "browsish_handoff_seed");
      SendCdpCommand(kCdpCreateIsolatedWorld, "Page.createIsolatedWorld",
                     std::move(params));
      return;
    }

    if (*id == kCdpCreateIsolatedWorld) {
      std::optional<int> ctx_id =
          result ? result->FindInt("executionContextId") : std::nullopt;
      if (!ctx_id) {
        ScheduleFinishWithError(
            "Could not create isolated world for storage seeding");
        return;
      }

      base::DictValue storage_data;
      if (const base::ListValue* ls = payload_.FindList("localStorage")) {
        storage_data.Set("localStorage", ls->Clone());
      }
      if (const base::ListValue* ss = payload_.FindList("sessionStorage")) {
        storage_data.Set("sessionStorage", ss->Clone());
      }
      if (const base::ListValue* idb = payload_.FindList("indexedDb")) {
        storage_data.Set("indexedDb", idb->Clone());
      }

      base::DictValue params;
      params.Set("contextId", *ctx_id);
      params.Set("expression", BuildStorageSeederScript(storage_data));
      params.Set("awaitPromise", true);
      params.Set("returnByValue", true);
      SendCdpCommand(kCdpEvaluateSeeder, "Runtime.evaluate", std::move(params));
      return;
    }

    if (*id == kCdpEvaluateSeeder) {
      if (result && result->FindDict("exceptionDetails")) {
        const std::string* desc = result->FindStringByDottedPath(
            "exceptionDetails.exception.description");
        const std::string* text =
            result->FindStringByDottedPath("exceptionDetails.text");
        std::string msg =
            desc ? *desc : (text ? *text : "Storage seeder script threw");
        ScheduleFinishWithError("Storage seeding failed: " + msg);
        return;
      }
      if (const base::DictValue* val =
              result ? result->FindDictByDottedPath("result.value") : nullptr) {
        result_.local_storage =
            static_cast<uint64_t>(val->FindInt("localStorage").value_or(0));
        result_.session_storage =
            static_cast<uint64_t>(val->FindInt("sessionStorage").value_or(0));
        result_.indexed_db_databases = static_cast<uint64_t>(
            val->FindInt("indexedDbDatabases").value_or(0));
      }
      ScheduleFinishSuccess();
    }
  }

  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override {
    agent_host_.reset();
    if (!finished_) {
      ScheduleFinishWithError("DevTools agent closed during session seeding");
    }
  }

  bool IsTrusted() override { return true; }
  bool AllowUnsafeOperations() override { return true; }
  bool MayAttachToURL(const GURL& url, bool is_webui) override { return true; }

 private:
  enum class Stage {
    kSeedingCookies,
    kWaitingSeedCommit,
    kRunningStorageScript,
    kDone,
  };

  static constexpr int kCdpGetFrameTree = 1;
  static constexpr int kCdpCreateIsolatedWorld = 2;
  static constexpr int kCdpEvaluateSeeder = 3;

  void SeedCookies() {
    stage_ = Stage::kSeedingCookies;
    const base::ListValue* cookies = payload_.FindList("cookies");
    if (!cookies || cookies->empty()) {
      AfterCookiesSeeded();
      return;
    }

    content::StoragePartition* partition =
        web_contents_->GetBrowserContext()->GetDefaultStoragePartition();
    network::mojom::CookieManager* cookie_manager =
        partition ? partition->GetCookieManagerForBrowserProcess() : nullptr;
    if (!cookie_manager) {
      FinishWithError("CookieManager unavailable");
      return;
    }

    std::vector<std::pair<net::CanonicalCookie, GURL>> valid_cookies;
    valid_cookies.reserve(cookies->size());
    for (const base::Value& item : *cookies) {
      const base::DictValue* dict = item.GetIfDict();
      if (!dict) continue;
      GURL source_url;
      auto cc = BuildCanonicalCookie(*dict, target_url_, &source_url);
      if (cc) {
        valid_cookies.emplace_back(std::move(*cc), std::move(source_url));
      }
    }

    if (valid_cookies.empty()) {
      AfterCookiesSeeded();
      return;
    }

    pending_cookies_ = valid_cookies.size();
    const net::CookieOptions options = net::CookieOptions::MakeAllInclusive();
    for (auto& [cookie, source_url] : valid_cookies) {
      cookie_manager->SetCanonicalCookie(
          cookie, source_url, options,
          base::BindOnce(&SeedJob::OnCookieSet, weak_factory_.GetWeakPtr()));
    }
  }

  void OnCookieSet(net::CookieAccessResult access_result) {
    if (finished_) return;
    if (access_result.status.IsInclude()) {
      result_.cookies++;
    }
    if (pending_cookies_ > 0) {
      pending_cookies_--;
    }
    if (pending_cookies_ == 0) {
      AfterCookiesSeeded();
    }
  }

  bool HasOriginStorageToSeed() const {
    if (const base::ListValue* ls = payload_.FindList("localStorage");
        ls && !ls->empty()) {
      return true;
    }
    if (const base::ListValue* ss = payload_.FindList("sessionStorage");
        ss && !ss->empty()) {
      return true;
    }
    if (const base::ListValue* idb = payload_.FindList("indexedDb");
        idb && !idb->empty()) {
      return true;
    }
    return false;
  }

  void AfterCookiesSeeded() {
    if (finished_ || !web_contents_) {
      FinishWithError("Tab closed during cookie seeding");
      return;
    }
    if (!HasOriginStorageToSeed()) {
      FinishSuccess();
      return;
    }

    stage_ = Stage::kWaitingSeedCommit;
    seed_frame_tree_node_id_ =
        web_contents_->GetPrimaryMainFrame()->GetFrameTreeNodeId();
    seed_url_ = origin_url_.Resolve(
        "/__browsish_seed_" + base::UnguessableToken::Create().ToString());
    owner_->RegisterSeedUrl(seed_frame_tree_node_id_, seed_url_);
    interceptor_registered_ = true;

    content::NavigationController::LoadURLParams load_params(seed_url_);
    load_params.transition_type = ui::PAGE_TRANSITION_TYPED;
    // Bypass caches and any existing Service Worker on the origin so our local
    // URLLoaderRequestInterceptor always serves the synthetic document directly
    // with zero remote network traffic.
    load_params.reload_type = content::ReloadType::BYPASSING_CACHE;
    web_contents_->GetController().LoadURLWithParams(load_params);
  }

  void RunStorageSeederScript() {
    if (finished_ || !web_contents_) {
      FinishWithError("Tab closed before storage seeding");
      return;
    }
    stage_ = Stage::kRunningStorageScript;
    agent_host_ = content::DevToolsAgentHost::GetOrCreateFor(web_contents_);
    if (!agent_host_) {
      FinishWithError("Failed to create DevToolsAgentHost for storage seeding");
      return;
    }
    agent_host_->AttachClient(this);
    SendCdpCommand(kCdpGetFrameTree, "Page.getFrameTree", base::DictValue());
  }

  void SendCdpCommand(int id, const char* method, base::DictValue params) {
    if (!agent_host_) return;
    base::DictValue msg;
    msg.Set("id", id);
    msg.Set("method", method);
    if (!params.empty()) {
      msg.Set("params", std::move(params));
    }
    std::string json;
    if (base::JSONWriter::Write(msg, &json)) {
      agent_host_->DispatchProtocolMessage(this, base::as_byte_span(json));
    }
  }

  void UnregisterInterceptor() {
    if (interceptor_registered_) {
      interceptor_registered_ = false;
      owner_->UnregisterSeedUrl(seed_frame_tree_node_id_);
    }
  }

  void Cleanup() {
    timeout_timer_.Stop();
    UnregisterInterceptor();
    if (agent_host_) {
      agent_host_->DetachClient(this);
      agent_host_.reset();
    }
    Observe(nullptr);
  }

  void OnTimeout() {
    FinishWithError("Timed out seeding session storage");
  }

  void ScheduleFinishSuccess() {
    if (finished_) return;
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(&SeedJob::FinishSuccess, weak_factory_.GetWeakPtr()));
  }

  void ScheduleFinishWithError(std::string error) {
    if (finished_) return;
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE,
        base::BindOnce(&SeedJob::FinishWithError, weak_factory_.GetWeakPtr(),
                       std::move(error)));
  }

  void FinishSuccess() {
    if (finished_) return;
    finished_ = true;
    stage_ = Stage::kDone;
    result_.ok = true;
    Cleanup();
    owner_->OnJobFinished(job_id_, std::move(callback_), std::move(result_));
  }

  void FinishWithError(std::string error) {
    if (finished_) return;
    finished_ = true;
    stage_ = Stage::kDone;
    result_.ok = false;
    result_.error = std::move(error);
    Cleanup();
    owner_->OnJobFinished(job_id_, std::move(callback_), std::move(result_));
  }

  raw_ptr<BrowsishSessionSeeder> owner_;
  uint64_t job_id_;
  raw_ptr<content::WebContents> web_contents_;
  base::DictValue payload_;
  CompletionCallback callback_;

  Stage stage_ = Stage::kSeedingCookies;
  bool finished_ = false;
  GURL target_url_;
  GURL origin_url_;
  GURL seed_url_;
  content::FrameTreeNodeId seed_frame_tree_node_id_;
  bool interceptor_registered_ = false;
  size_t pending_cookies_ = 0;
  SeedResult result_;
  scoped_refptr<content::DevToolsAgentHost> agent_host_;
  base::OneShotTimer timeout_timer_;
  base::WeakPtrFactory<SeedJob> weak_factory_{this};
};

BrowsishSessionSeeder::BrowsishSessionSeeder() = default;
BrowsishSessionSeeder::~BrowsishSessionSeeder() = default;

void BrowsishSessionSeeder::StartSeed(uint64_t tab_id,
                                      content::WebContents* web_contents,
                                      base::DictValue payload,
                                      CompletionCallback callback) {
  const uint64_t job_id = next_job_id_++;
  auto job = std::make_unique<SeedJob>(this, job_id, web_contents,
                                       std::move(payload), std::move(callback));
  SeedJob* raw_job = job.get();
  active_jobs_.emplace(job_id, std::move(job));
  raw_job->Start();
}

void BrowsishSessionSeeder::CancelAll() {
  active_jobs_.clear();
  pending_seed_urls_.clear();
}

std::unique_ptr<content::URLLoaderRequestInterceptor>
BrowsishSessionSeeder::MaybeCreateSeedInterceptor(
    content::FrameTreeNodeId frame_tree_node_id) {
  auto it = pending_seed_urls_.find(frame_tree_node_id);
  if (it == pending_seed_urls_.end()) {
    return nullptr;
  }
  return std::make_unique<SeedURLLoaderRequestInterceptor>(it->second);
}

void BrowsishSessionSeeder::RegisterSeedUrl(
    content::FrameTreeNodeId frame_tree_node_id,
    const GURL& seed_url) {
  pending_seed_urls_[frame_tree_node_id] = seed_url;
}

void BrowsishSessionSeeder::UnregisterSeedUrl(
    content::FrameTreeNodeId frame_tree_node_id) {
  pending_seed_urls_.erase(frame_tree_node_id);
}

void BrowsishSessionSeeder::OnJobFinished(uint64_t job_id,
                                          CompletionCallback callback,
                                          SeedResult result) {
  auto it = active_jobs_.find(job_id);
  std::unique_ptr<SeedJob> owned;
  if (it != active_jobs_.end()) {
    owned = std::move(it->second);
    active_jobs_.erase(it);
  }
  if (callback) {
    std::move(callback).Run(std::move(result));
  }
}

}  // namespace browsish
