#include "chrome/browser/browsish/chrome_browser_main_extra_parts_browsish.h"

#include "chrome/browser/browsish/browsish_chrome_host.h"
#include "chrome/browser/profiles/profile.h"

namespace browsish {

ChromeBrowserMainExtraPartsBrowsish::ChromeBrowserMainExtraPartsBrowsish() =
    default;
ChromeBrowserMainExtraPartsBrowsish::~ChromeBrowserMainExtraPartsBrowsish() =
    default;

void ChromeBrowserMainExtraPartsBrowsish::PostProfileInit(
    Profile* profile,
    bool is_initial_profile) {
  if (!is_initial_profile || !profile || profile->IsOffTheRecord()) {
    return;
  }
  if (!BrowsishChromeHost::Get().IsEnabled()) {
    return;
  }
  BrowsishChromeHost::Get().Initialize(profile);
}

void ChromeBrowserMainExtraPartsBrowsish::PostMainMessageLoopRun() {
  if (!BrowsishChromeHost::Get().IsEnabled()) {
    return;
  }
  BrowsishChromeHost::Get().Shutdown();
}

}  // namespace browsish
