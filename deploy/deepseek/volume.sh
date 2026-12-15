#!/usr/bin/env bash
# 面向个人部署的离线一致性备份。运行中的服务会短暂停止，完成或失败后恢复原状态。
set -euo pipefail
umask 077
fail() { printf '%s\n' "$1" >&2; exit 1; }
usage='用法：volume.sh backup 归档路径 | volume.sh restore 归档路径 新卷名'
[[ $# -ge 2 ]] || fail "$usage"
action=$1
file=$2
[[ -n "$file" ]] || fail "$usage"
compose=(docker compose -f compose.deepseek.yml)
if [[ -n "${DEEPSEEK_BOT_HOST:-}" ]]; then compose+=(-f deploy/deepseek/https.yml); fi
isolated=(docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user 1000:1000)
case "$action" in
  backup)
    [[ $# == 2 ]] || fail "$usage"
    [[ ! -e "$file" && ! -L "$file" && ! -e "$file.sha256" && ! -L "$file.sha256" ]] || fail '归档或校验文件已存在，请指定新路径。'
    id=$("${compose[@]}" ps --all --quiet bot)
    [[ "$id" =~ ^[a-f0-9]{12,64}$ ]] || fail '未找到唯一的服务容器，请核对 Compose 项目名。'
    source_volume=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$id")
    [[ "$source_volume" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]+$ ]] || fail '当前服务没有使用独立数据卷。'
    image=$(docker inspect --format '{{.Image}}' "$id")
    running=$(docker inspect --format '{{.State.Running}}' "$id")
    tmp=$(mktemp -- "$file.tmp.XXXXXXXX")
    cleanup_archive() {
      rm -f -- "$tmp" "$tmp.sha256"
      if [[ "$running" == true ]]; then docker start "$id" >/dev/null; fi
    }
    trap cleanup_archive EXIT
    if [[ "$running" == true ]]; then docker stop --time 90 "$id" >/dev/null; fi
    [[ -z "$(docker ps --quiet --filter "volume=$source_volume")" ]] || fail '数据卷仍被其他容器使用。'
    "${isolated[@]}" --mount "type=volume,source=$source_volume,target=/data,readonly" "$image" \
      tar -C /data -cf - . | gzip -1 >"$tmp"
    gzip -t -- "$tmp"
    sha256sum <"$tmp" | cut -d ' ' -f 1 >"$tmp.sha256"
    # 同目录硬链接以原子方式拒绝覆盖同名旧文件。
    ln -T -- "$tmp" "$file"
    ln -T -- "$tmp.sha256" "$file.sha256"
    printf '%s\n' '已保存备份及 SHA-256 校验文件。'
    ;;
  restore)
    [[ $# == 3 ]] || fail "$usage"
    volume=$3
    [[ "$volume" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]+$ ]] || fail '请指定有效的新数据卷名称。'
    [[ -r "$file" && -r "$file.sha256" ]] || fail '缺少备份或校验文件。'
    expected=$(<"$file.sha256")
    [[ "$expected" =~ ^[a-f0-9]{64}$ && "$expected" == "$(sha256sum <"$file" | cut -d ' ' -f 1)" ]] || fail '备份摘要不匹配。'
    gzip -t -- "$file"
    if docker volume inspect "$volume" >/dev/null 2>&1; then fail '目标卷已存在，请另选一个新卷。'; fi
    image=${DEEPSEEK_BOT_IMAGE:?请指定本地已有的服务镜像}
    docker image inspect "$image" >/dev/null
    identity=$(cat /proc/sys/kernel/random/uuid)
    docker volume create --label "deepseek.restore=$identity" "$volume" >/dev/null
    [[ "$(docker volume inspect --format '{{index .Labels "deepseek.restore"}}' "$volume")" == "$identity" ]] || fail '创建新卷失败。'
    gzip -dc -- "$file" | "${isolated[@]}" -i --mount "type=volume,source=$volume,target=/data" "$image" \
      tar -C /data --no-same-owner --same-permissions --keep-old-files -xf -
    printf '已恢复至新卷 %s，原卷保持不变。\n' "$volume"
    ;;
  *) fail "$usage" ;;
esac
