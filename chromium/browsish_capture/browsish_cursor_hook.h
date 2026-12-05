#ifndef CONTENT_PUBLIC_BROWSER_BROWSISH_CURSOR_HOOK_H_
#define CONTENT_PUBLIC_BROWSER_BROWSISH_CURSOR_HOOK_H_

#include "content/common/content_export.h"

namespace content {
class WebContents;
using BrowsishCursorCallback = void (*)(WebContents* web_contents,
                                        int cursor_type);
CONTENT_EXPORT void SetBrowsishCursorCallback(
    BrowsishCursorCallback cb);
}  // namespace content

#endif  // CONTENT_PUBLIC_BROWSER_BROWSISH_CURSOR_HOOK_H_
