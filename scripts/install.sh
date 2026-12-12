#!/bin/sh
# 安装 lark-cli 转接脚本（可选）：让终端里的 Claude 用 lark-cli 给你发消息时，自动带上【窗口名】，
# 并且你在飞书里引用这条消息回复时，能发回同一个窗口。
# 装到一个在 PATH 里排在真正 lark-cli 前面的目录（默认 ~/.local/bin，可以用第一个参数指定）。
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${1:-$HOME/.local/bin}"
REAL="$(command -v lark-cli || true)"
mkdir -p "$DEST"
sed "s#__FEISHU_CC_DIR__#$REPO#" "$REPO/scripts/lark-cli-shim" > "$DEST/lark-cli"
chmod +x "$DEST/lark-cli"
echo "已安装：$DEST/lark-cli → $REPO/lark-send.mjs"

# 检查 PATH 顺序：转接脚本必须排在真正的 lark-cli 前面
first="$(PATH="$PATH" command -v lark-cli || true)"
if [ "$first" != "$DEST/lark-cli" ]; then
  echo ""
  echo "⚠ 现在 PATH 里先找到的是：${first:-（没有）}"
  echo "  把下面这行加到 ~/.zshrc 末尾，然后重开终端："
  echo "    export PATH=\"$DEST:\$PATH\""
  echo "  注意：如果你在 ~/.zshrc 里给 lark-cli 定义了同名函数，函数里要用 command lark-cli 调用，才会经过转接。"
fi
echo ""
echo "卸载：rm \"$DEST/lark-cli\""
