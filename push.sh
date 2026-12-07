#!/bin/bash
# 一键推送音源代码到 zhong228/mireo-5in1-source
# 优先直连 GitHub，失败自动切国内镜像；令牌从 ~/.git-credentials 读取
set -u
cd "$(dirname "$0")" || exit 1

echo "=== 提交本地改动 ==="
if [ -n "$(git status --porcelain)" ]; then
  git add worker.js lx-source.js make-config.py push.sh 2>/dev/null
  MSG="${1:-update: 音源功能更新}"
  git -c user.name="zhong228" -c user.email="zhong228@users.noreply.github.com" commit -m "$MSG" 2>&1 | tail -3
else
  echo "无改动需要提交"
fi

echo ""
echo "=== 推送（优先直连 → 失败切国内镜像）==="
push_with_retry() {
  local remote="$1" label="$2" i out
  for i in 1 2 3 4 5; do
    out=$(CI=1 GIT_TERMINAL_PROMPT=0 git push "$remote" main 2>&1)
    if echo "$out" | grep -qE "main -> main|Everything up-to-date"; then
      echo "✓ $label 推送成功"
      echo "$out" | tail -2
      return 0
    fi
    if echo "$out" | grep -qE "denied|403 \(; 401"; then
      echo "✗ $label 认证失败: $(echo "$out" | tail -1)"
      return 1
    fi
    echo "  $label 第 $i 次未通，重试..."
    sleep 3
  done
  return 1
}

if push_with_retry origin "直连"; then
  exit 0
fi
echo "直连不通，切换国内镜像..."
if push_with_retry mirror "国内镜像"; then
  exit 0
fi
echo "✗ 两条通道都不通，请检查网络"
exit 1
