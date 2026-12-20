#!/bin/sh
# Register CloudWork’s built-in Linux helper; the kernel modules load only on use.
# Usage: install.sh <cloudwork-service-group> [cloudwork-service-user]
# CLOUDWORK_ROOT specifies a staging root; staged copies do not affect the host.
set -eu
group=${1:?usage: install.sh <cloudwork-service-group> [cloudwork-service-user]}
user=${2:-}
here=$(cd "$(dirname "$0")" && pwd)
root=${CLOUDWORK_ROOT:-}
libexec=$root/usr/local/libexec
units=$root/etc/systemd/system

name_ok() { case $1 in ''|-*|*[!A-Za-z0-9_.-]*) return 1;; esac; }
name_ok "$group" || { echo "服务用户组名称无效：$group" >&2; exit 2; }
case $root in '') ;; /) echo "暂存路径不能是 /" >&2; exit 2;; /*) ;; *) echo "暂存路径应为绝对路径" >&2; exit 2;; esac
if [ -n "$user" ]; then
  name_ok "$user" || { echo "服务用户名无效：$user" >&2; exit 2; }
  [ -z "$root" ] || { echo "暂存模式不写入主机用户目录" >&2; exit 2; }
  id -u "$user" >/dev/null 2>&1 || { echo "服务用户不存在：$user" >&2; exit 2; }
  home=$(getent passwd "$user" | cut -d: -f6)
  [ -d "$home" ] || { echo "服务用户主目录不存在：${home:-未找到}" >&2; exit 2; }
fi

tmp=$(mktemp -d)
trap 'rm -f "$tmp/socket" "$tmp/usbip.conf"; rmdir "$tmp"' EXIT
install -d -m 0755 "$libexec" "$units"
sed "s/^SocketGroup=.*/SocketGroup=$group/" "$here/cloudwork-usbip-helper.socket" > "$tmp/socket"
changed=0
copy_if_changed() {
  if ! cmp -s "$1" "$2"; then
    install -m "$3" "$1" "$2"
    changed=1
  fi
}
copy_if_changed "$here/cloudwork-usbip-helper.py" "$libexec/cloudwork-usbip-helper.py" 0755
copy_if_changed "$here/cloudwork-usbip-helper.service" "$units/cloudwork-usbip-helper.service" 0644
copy_if_changed "$tmp/socket" "$units/cloudwork-usbip-helper.socket" 0644

if [ -n "$root" ]; then
  echo "CloudWork USB/IP helper staged (no services changed)"
  exit 0
fi
systemctl daemon-reload
if [ "$changed" = 1 ] && systemctl is-active --quiet cloudwork-usbip-helper.socket; then
  systemctl stop cloudwork-usbip-helper.service
  systemctl restart cloudwork-usbip-helper.socket
fi
systemctl enable --now cloudwork-usbip-helper.socket

if [ -n "$user" ]; then
  ug=$(id -gn "$user")
  for part in .config .config/systemd .config/systemd/user .config/systemd/user/cloudwork.service.d; do
    [ -d "$home/$part" ] || install -d -m 0755 -o "$user" -g "$ug" "$home/$part"
  done
  printf '[Service]\nEnvironment=CW_USB_HELPER=/run/cloudwork-usbip/helper.sock\n' > "$tmp/usbip.conf"
  install -m 0644 -o "$user" -g "$ug" "$tmp/usbip.conf" "$home/.config/systemd/user/cloudwork.service.d/usbip.conf"
fi
echo "CloudWork USB/IP helper installed; group=$group; service user=${user:-none}"
