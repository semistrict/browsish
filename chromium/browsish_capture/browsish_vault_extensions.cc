#include "chrome/browser/browsish/browsish_vault_extensions.h"

#include "base/containers/fixed_flat_set.h"
#include "url/gurl.h"
#include "url/origin.h"

namespace browsish {

namespace {

constexpr char kExtensionScheme[] = "chrome-extension";

constexpr auto kVaultExtensions = base::MakeFixedFlatSet<std::string_view>({
    // 1Password: stable, then the other IDs its native messaging host accepts.
    "aeblfdkhhhdcdjpifhhbdiojplfjncoa",
    "bkpbhnjcbehoklfkljkkbbmipaphipgl",
    "dppgmdbiimibapkepcbdbmkaabgiofem",
    "gejiddohjgogedgjnonbofjigllpkmbf",
    "hjlinigoblmkhjejkmbegnoaljkphmgo",
    "khgocmkkpikpnmmkgmdnfckapcdkgfaf",
    // Apple Passwords: Chrome Web Store, Edge Add-ons.
    "pejdijmoenmkgeppbflobdenhhabjlaj",
    "mfbcdcnpokpoajjciilocoachedjkima",
    // Bitwarden: stable, then the other IDs its native messaging host accepts.
    "nngceckbapebfimnlniiiahkandclblb",
    "ccnckbpmaceehanjmeomladnmlffdjgn",
    "hccnnhgbibccigepcmlgppchkpfdophk",
    "jbkfoedolllekgbhcbcoahefnbanhhlh",
    // KeePassXC-Browser: Chrome Web Store, Edge Add-ons.
    "oboonakemofpalcgghocfoadofidjkkk",
    "pdffhmdngciaglkoonimfcmckehcpafo",
    // Dashlane, Enpass, Keeper, LastPass, NordPass, Proton Pass, RoboForm.
    "fdjamakpfbbddfjaooikfcpapjohcfmg",
    "kmcfomidfpdkfieipokbalgegidffkal",
    "bfogiafebfohielmmehodmfbbebbbpei",
    "hdokiejnpimakedhajhdlcegeplioahd",
    "eiaeiblijfjekdanodkjadfinkhbfgcd",
    "ghmbeldphafepmbegfdlkpapadhbakde",
    "pnlccmojcmeohlpggmfnbbiapkmbliob",
});

}  // namespace

bool IsVaultExtension(std::string_view extension_id) {
  return kVaultExtensions.contains(extension_id);
}

bool IsVaultURL(const GURL& url) {
  const url::Origin origin = url::Origin::Create(url);
  return origin.scheme() == kExtensionScheme && IsVaultExtension(origin.host());
}

}  // namespace browsish
