#pragma once

#include "chrome/browser/chrome_browser_main_extra_parts.h"

class Profile;

namespace browsish {

class ChromeBrowserMainExtraPartsBrowsish : public ChromeBrowserMainExtraParts {
 public:
  ChromeBrowserMainExtraPartsBrowsish();
  ChromeBrowserMainExtraPartsBrowsish(
      const ChromeBrowserMainExtraPartsBrowsish&) = delete;
  ChromeBrowserMainExtraPartsBrowsish& operator=(
      const ChromeBrowserMainExtraPartsBrowsish&) = delete;
  ~ChromeBrowserMainExtraPartsBrowsish() override;

  // ChromeBrowserMainExtraParts:
  void PostProfileInit(Profile* profile, bool is_initial_profile) override;
  void PostMainMessageLoopRun() override;
};

}  // namespace browsish
