#!/bin/sh
# 启动 feishu-cc：程序退出了就自动重新拉起（飞书里发 /restart 就是让它退出后重启）。
# 要彻底停掉：在这个终端按 Ctrl+C
cd "$(dirname "$0")"
while true; do
  node bridge.mjs
  echo "feishu-cc 退出了（$?），1 秒后重启"
  sleep 1
done
