# VIB-020 Windows cookie-import cost

Windows browser-cookie import is disabled at the desktop IPC boundary and its
control is hidden in the Windows UI. Existing saved-login profiles are
untouched, and direct sign-in remains available.

The Windows installer excludes the optional `rookie-cookies-win32-x64-msvc`
package. The measured native binary was 6,007,296 bytes; no new performance
measurement is claimed by this change. Other platform cookie import remains
packaged and available.
