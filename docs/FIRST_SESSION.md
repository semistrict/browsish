# Your first Browsish session

These steps describe the hosted web client. A full walkthrough on the release candidate is still pending.

1. Open the Browsish address supplied by your host. Choose **Sign in with** followed by the identity provider’s domain. Complete sign-in and return to Browsish. If you land on a waitlist, you’ll need access before you can continue.
2. Once the browser opens, enter a page address in the Browsish address bar. Scroll and type in a text field to check that the remote page responds. Chromium runs in the cloud. Your device draws the page and sends your input. Sites see the cloud browser’s network connection.
3. Save your work, then choose **Sleep browser** in the menu. Wait for confirmation that the profile was saved. Choose **Wake browser** to resume.

## Time and saved data

The default trial gives a new account **10 minutes total** of running browser time. Your host can change the allowance. Leaving a viewer doesn’t necessarily stop the browser immediately. Use **Sleep browser** when you finish. At **Free trial limit reached**, the account can’t start another session. Contact your host about access. Exhaustion leaves the saved profile intact.

Cookies, history, saved logins, extensions and site data belong to the remote profile. Sites can still ask you to sign in again. Save drafts and download files to your device before sleep. Don’t rely on open pages or running scripts resuming. Uploads and downloads aren’t part of the profile. Tab chat, comments and markup disappear when the browser stops.

## Share a tab and end access

Open the intended tab. Keep **lock to site** checked and choose **Share read** for viewing or **Share write** for interaction. Give the copied link only to someone you trust. They can see private content, and a writer can act as you on signed-in sites.

A new device normally has ten minutes to open the link. **Expiry won’t disconnect a device that already joined.** To end a tab share, close the shared tab inside Browsish. Sleeping the remote browser also ends tab links. Closing your local viewer alone won’t do this. For a whole-browser link or individual device revocation, contact your host. A self-service revoke control and immediate disconnect of active guests remain unverified.

## Report a problem

Soon after the issue, choose **Report What You Just Saw** in the menu (Alt+B or a three-finger tap). Describe what you did and what you expected. Review the preview before choosing **Send**. **Include what I saw** adds a screenshot and recent replay by default. A page copy is optional. Even without those attachments, reports include the page address, open tabs, recent errors and device and connection details. Avoid reporting from sensitive pages.

## Proposed launch coverage

No client has completed the hosted walkthrough. Local checks cover only the behaviors listed here.

| Client | Evidence and limits |
| --- | --- |
| Desktop web with WebGL2 | Local synthetic checks covered page display, input, tab switching and reconnect. Hosted sign-in and system clipboard behavior remain unverified. |
| Native macOS with Metal | Proposed for testing on a Mac. Web menu labels and shortcuts may differ. |
| Mobile web, including iOS Home Screen | Physical-device checks are pending. For iOS Lock Screen alerts, use Safari’s **Share** → **Add to Home Screen**, then open the installed app and allow notifications. No native mobile app is promised. |

A hidden web viewer normally disconnects after two minutes unless playing audio. Return to reconnect. The remote browser may have gone to sleep in the meantime.
