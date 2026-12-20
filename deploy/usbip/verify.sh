#!/bin/sh
# Read-only status; no modules are loaded or devices touched.
set -u
for module in vhci_hcd usbip_host; do
  if [ -d "/sys/module/$module" ]; then echo "module:$module=loaded"; else echo "module:$module=not-loaded"; fi
done
if [ -S /run/cloudwork-usbip/helper.sock ]; then echo "helper=socket-present"; else echo "helper=socket-absent"; fi
dropin="$HOME/.config/systemd/user/cloudwork.service.d/usbip.conf"
if [ -f "$dropin" ] && grep -q '^\[Service\]' "$dropin" && grep -q '^Environment=CW_USB_HELPER=' "$dropin"; then echo "dropin=ok"; else echo "dropin=missing-or-invalid"; fi
