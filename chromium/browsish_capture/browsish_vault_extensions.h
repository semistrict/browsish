#ifndef CHROME_BROWSER_BROWSISH_BROWSISH_VAULT_EXTENSIONS_H_
#define CHROME_BROWSER_BROWSISH_BROWSISH_VAULT_EXTENSIONS_H_

#include <string_view>

class GURL;

namespace browsish {

// Password managers. Once unlocked, their pages and service workers can read every secret in
// the user's vault, so no DevTools client may inspect them or read their storage: not agents
// over --remote-debugging-port or the server's CDP endpoints (InspectorSession), nor Chrome's own DevTools. Only
// the in-process client that streams the browser to its user attaches to them.
//
// These functions are pure and may be called from any thread.
bool IsVaultExtension(std::string_view extension_id);

// Whether `url`, or the origin a blob: URL belongs to, is a page or script of one.
bool IsVaultURL(const GURL& url);

}  // namespace browsish

#endif  // CHROME_BROWSER_BROWSISH_BROWSISH_VAULT_EXTENSIONS_H_
