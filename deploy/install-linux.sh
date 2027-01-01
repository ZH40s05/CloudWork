#!/bin/sh
set -eu
umask 077
src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
root=${XDG_DATA_HOME:-$HOME/.local/share}/cloudwork-client
case $root in /*) ;; *) echo "需要绝对路径" >&2; exit 1 ;; esac
if [ -L "$root" ]; then echo "拒绝使用符号链接目录" >&2; exit 1; fi
if [ ! -e "$root" ]; then mkdir -m 700 -p "$root"; fi
[ "$(stat -c %u:%a "$root")" = "$(id -u):700" ] || { echo "请检查安装目录所有者和权限（应为 700）" >&2; exit 1; }
validate() {
    [ -L "$1" ] || return 1
    dir=$(readlink "$1")
    case "$dir" in */*|*[!A-Za-z0-9.-]*|.|..) return 1 ;; release.*) ;; *) return 1 ;; esac
    [ -f "$root/$dir/clients/portable/panel.mjs" ] && [ ! -L "$root/$dir" ]
}
old=
if [ -e "$root/current" ] || [ -L "$root/current" ]; then
    validate "$root/current" || { echo "已有安装不属于 CloudWork" >&2; exit 1; }
    old=$dir
fi
case "${1:-}" in
    --rollback) validate "$root/previous" || { echo "无可用的旧版" >&2; exit 1; }; next=$dir ;;
    ""|--no-start)
        [ -x "$src/CloudWork" ] && [ -x "$src/node" ] && [ -f "$src/clients/portable/panel.mjs" ] || exit 1
        "$src/cloudwork-client" --version
        next=$(basename "$(mktemp -d "$root/release.XXXXXXXX")")
        cp -a "$src/." "$root/$next/"
        chmod 700 "$root/$next"
        "$root/$next/node" "$root/$next/clients/portable/panel.mjs" --register "$root/current"
        ;;
    *) echo "用法：install-linux.sh [--no-start|--rollback]" >&2; exit 2 ;;
esac
if [ -n "$old" ]; then
    ln -s "$old" "$root/.previous.$$"
    mv -Tf "$root/.previous.$$" "$root/previous"
fi
ln -s "$next" "$root/.current.$$"
mv -Tf "$root/.current.$$" "$root/current"
echo "已安装到用户应用菜单。更新或回退后，请从设置退出旧进程并重新打开 CloudWork。"
if [ "$#" = 0 ]; then exec "$root/current/cloudwork-client" --gui; fi
