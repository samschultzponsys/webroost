# WebRoost — manual test checklist

Run this on the target machine (Fedora 44, KDE Plasma 6, Wayland) before
announcing a release. Note the version under test: `webroost --version`.

Setup: install the rpm (`sudo dnf install ./webroost-<ver>-x86_64.rpm`), copy
`examples/apps.yaml` to `~/.config/webroost/apps.yaml`, replace the PBX host,
then run `webroost --install linkus`, `webroost --install outlook` and
`webroost --install claude`.

Tip: start an app from a terminal with `WEBROOST_DEBUG=1 webroost --app <id>` to
see show/hide events, denied permissions and redirects that leave
`allowed_origins`.

## 1. Tray toggle
- [ ] `webroost --app claude` shows the window and a Claude tray icon (not a generic one).
- [ ] Left-click the tray icon: the window hides. Click again: it comes back, focused.
- [ ] Minimise the window, then click the tray icon: it is restored.
- [ ] Right-click the tray icon: the menu shows *Hide Claude / Reload / Mute notifications / Manage apps… / Quit*.
- [ ] The window close button hides it to the tray (the process keeps running: `pgrep -fa "webroost --app claude"`).
- [ ] Ctrl+W hides; Ctrl+Q does **not** quit.
- [ ] *Quit* from the tray menu exits the process.
- [ ] Run `webroost --app claude` while it is running: the existing window appears; no second tray icon.
- [ ] Resize and move the window, quit and restart: the size (and position on X11) is restored.
- [ ] Quit and restart: still logged in.

## 2. Notification while hidden
- [ ] Hide Outlook to the tray. Send yourself an email: a native KDE notification appears with the Outlook icon.
- [ ] Click the notification: the Outlook window appears and is focused.
- [ ] Tray menu → *Mute notifications*. Send another email: no notification. Unmute: notifications return (the setting survives a restart).
- [ ] The unread count in the page title (e.g. "(3)") shows a red badge with the number on the tray icon and taskbar entry; it clears when read.

## 3. Linkus incoming call while hidden
- [ ] Linkus started from autostart, hidden (`--hidden`), with only its tray icon visible.
- [ ] Wait at least 10 minutes hidden (to catch timer throttling), then call the extension from another phone.
- [ ] The ringtone plays through the headset/speakers while the window is still hidden.
- [ ] A call notification appears and stays on screen (`urgent_notifications: true`).
- [ ] Clicking the notification shows Linkus; you can answer and the audio works both ways.
- [ ] No microphone permission prompt appears (granted for `allowed_origins`).
- [ ] Suspend and resume the laptop, then call again: it still rings (`reload_on_resume`).

## 4. Headset buttons (Yealink WH64, WebHID)
- [ ] `ls -l /dev/hidraw*` shows the headset node with an ACL for your user (`getfacl /dev/hidraw<N>`) — the udev rule is active.
- [ ] Linkus shows the headset as connected without any device chooser.
- [ ] Incoming call: the headset's answer button answers. The hang-up button ends the call.
- [ ] Mute on the headset mutes in Linkus (and the LED follows).
- [ ] Quit and restart Linkus: the headset is picked up again with no prompt.
- [ ] Unplug and replug the headset (or power-cycle the dongle): it reconnects.

## 5. Microsoft 365 login
- [ ] Clear the profile (`rm -rf ~/.config/webroost/profiles/outlook`) and start Outlook.
- [ ] The Microsoft sign-in (login.microsoftonline.com) stays inside the app window, MFA included.
- [ ] If your tenant uses ADFS/Okta: add its origin to `allowed_origins`. Sign-in must not open the browser.
- [ ] "Stay signed in?" → Yes. Quit and restart: still signed in.
- [ ] Popups from Outlook (e.g. pop-out compose, OAuth consent) open as child windows of the app.

## 6. External link handling
- [ ] Click a link to a foreign site in an email: it opens in the default browser, not in the app.
- [ ] Right-click a link → *Open link in browser* / *Copy link address* work.
- [ ] In Claude, a link in a chat response opens in the browser.
- [ ] `mailto:` links open the default mail handler.
- [ ] Download an attachment: it lands in ~/Downloads, and a notification opens the folder.

## 7. Autostart
- [ ] `ls ~/.config/autostart/` shows `webroost-linkus.desktop` and `webroost-outlook.desktop` (apps with `autostart: true`).
- [ ] Log out and back in: Linkus and Outlook start hidden, with tray icons only.
- [ ] In the manager, turn off autostart for Outlook: the autostart file is removed. Log in again: Outlook doesn't start.
- [ ] `webroost --uninstall outlook` removes both the menu and autostart entries.

## 8. Manager UI & adding apps
- [ ] Launch *WebRoost* from the app menu. The manager lists the configured apps with icons.
- [ ] *+ Add app* → paste `https://claude.ai` → *Fetch details*: name, icon and origins fill in.
- [ ] Save with "Add to the application menu": the app appears in the KDE menu with its icon.
- [ ] Linkus *Edit* → *Headset / HID devices* → *Detect connected devices*: the WH64 is listed; *Any from vendor* adds `vendorId 0x6993`.
- [ ] Changes are written to `~/.config/webroost/apps.yaml`, and its comments are kept.

## 9. Duplicates, icons and service-worker notifications
- [ ] Manager → **Duplicate** on Claude: the form shows `claude-2`, "Claude (2)", a colour and label "2". Save, open it, and sign in with a second account. The first Claude stays signed in to the first account.
- [ ] Both Claude tray icons are visibly different (colour + "2" chip). The menu entries show the same icons.
- [ ] Add `https://outlook.cloud.microsoft` fresh: the icon has no white square behind it ("Restore background" is offered). After signing in, the icon is Outlook's own.
- [ ] Outlook hidden in the tray → send yourself an email: a KDE popup appears (not just the sound). Clicking it opens Outlook on that email.
- [ ] Unread badge at tray size is readable (digit or "9+") and doesn't hide the icon.

## 10. Packaging
- [ ] `rpm -ql webroost | grep -E '^/opt/webroost/webroost$|^/usr/lib/udev'` and `/usr/bin/webroost` exist.
- [ ] `sudo dnf remove webroost` removes `/usr/bin/webroost` and the udev rule. `~/.config/webroost` is untouched.
- [ ] The AppImage runs (`chmod +x` it, then `./webroost-<ver>-x86_64.AppImage`) and `--install` writes `Exec=` pointing at the AppImage.
- [ ] Flatpak: `flatpak install --user ./webroost-<ver>-x86_64.flatpak`, then repeat sections 1, 2 and 4.

## 11. Since 5.3
- [ ] **Signed out:** in Outlook (hidden in the tray), sign out from another browser or clear the app's cookies, then wait a minute: "Outlook needs you to sign in again" pops up; the tray tooltip says *signed out* and the tray menu starts with *Signed out: sign in to Outlook…*. Sign in: both go away.
- [ ] **New-mail click-through:** send yourself an email while Outlook is in the tray; click the popup: Outlook opens **on that email**, not just the inbox.
- [ ] **Incoming call:** Linkus *Edit* → tick *Incoming calls…*. Call the extension: Linkus comes up and the popup appears bottom-right, above other windows, with the caller. *Answer* answers (audio both ways); on the next call *Decline* rejects it. Answering on the headset closes the popup. A call nobody answers: the popup goes when it stops ringing.
- [ ] If *Answer* says the button wasn't found: right-click Linkus's answer button during a call → *Incoming calls → Answer button*, then try again.
- [ ] **Global shortcut:** set Ctrl+Alt+O for Outlook. KDE asks once to allow it. From another app, Ctrl+Alt+O shows Outlook; again hides it. It's listed in *System Settings → Shortcuts*.
- [ ] **Quiet hours:** set Outlook's quiet hours to cover the current time: new mail gives no popup but the badge counts up. Remove them: popups return.
- [ ] **Backups:** *Backups…* → *Choose…* a folder: a `webroost-backup-<date>.webroost` appears there right away. *Import…* on another computer restores the apps.
- [ ] **Look:** set an app's colour scheme to Dark: sites that follow the system (Claude, Outlook) turn dark within a few seconds. Add `body { outline: 4px solid red }` as custom CSS: the red frame appears; remove it: gone.
- [ ] **Find:** Ctrl+F in any app opens the find bar top-right; typing highlights matches and shows "1/3"; Enter / Shift+Enter move; Esc closes it. With *Send all keyboard shortcuts to the page* ticked, Ctrl+F goes to the site instead.

## 12. In-app updates (since 5.4)
Install the previous release first, then publish (or wait for) a newer one. Use **Check now** in the manager to skip the 12-hour wait.
- [ ] **Flatpak, repository online:** within a few minutes of the check, "WebRoost <new> installed" appears without any click; `flatpak list --app --columns=application,version | grep -i roost` shows the new version; running apps restart onto it when idle.
- [ ] **Flatpak, repository offline:** the notification says an update is available; clicking it opens the manager, downloads and verifies the `.flatpak`, and Discover opens with an Install/Update button.
- [ ] **AppImage / tar.gz:** updated without a click; the tar.gz folder's previous version is in `<folder>.old`.
- [ ] **rpm / deb / pacman:** clicking the notification opens the manager, asks for the password once, and updates the package.
- [ ] **Windows:** clicking the notification installs and reopens the apps. Leaving the PC idle for 10+ minutes (no call) installs it by itself.
- [ ] Untick *Install them automatically*: the next update only notifies.

## 13. Game overlay (beta)
Tick *Get beta versions*, update, then *Overlay…* → *Turn on the game overlay*. Have two or three apps running (in the tray is fine).
- [ ] *Try it now* in the dialog shows the grid for a few seconds: every app has a tile; running ones show a preview, unread counts and badges; others are dimmed.
- [ ] **Over a game (borderless/windowed):** press Ctrl+Alt+Space in game: the grid appears on top and the game isn't minimized. Esc (or the shortcut) returns to the game with keyboard and mouse working in it.
- [ ] Pick an app: the same window you had running (same login, same open email) comes up large and on top with tabs at the bottom. Typing goes to the app straight away (no extra click needed).
- [ ] Click another tab: that app comes up and the first one goes back to the tray. *All apps* shows the grid again.
- [ ] *Back* (or the shortcut) puts everything back: apps that were in the tray are hidden again, an app that was open is back at its size and position, and the game has focus.
- [ ] Pick a dimmed (not running) app: it starts and comes up.
- [ ] Quit the app that started first: within ~10 s the shortcut still works (another app takes over).
- [ ] KDE: the first time, Plasma asks to allow the shortcut. Windows: the shortcut works while the game has focus.
- [ ] Turn the overlay off: the shortcut does nothing within a few seconds, and nothing else about the apps changed.
