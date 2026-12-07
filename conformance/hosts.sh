#!/usr/bin/env bash
# Local SSH test hosts for the integration suite: Docker containers running sshd on
# 127.0.0.1:22221..2222N, based on provider-layer's own default image (git, python3, setsid, flock).
#
#   conformance/hosts.sh up [count]   build the image, start the hosts, write conformance/.hosts.json
#   conformance/hosts.sh down         remove them
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
count="${2:-4}"

case "${1:-}" in
  up)
    work="${here}/.ssh"
    mkdir -p "${work}"
    [ -f "${work}/id_test" ] || ssh-keygen -q -t ed25519 -N '' -f "${work}/id_test" -C agenthaul-test
    cp "${work}/id_test.pub" "${work}/authorized_keys"
    cat > "${work}/Dockerfile" <<'EOF'
FROM node:22-bookworm
RUN apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q openssh-server python3 \
 && rm -rf /var/lib/apt/lists/* && mkdir -p /run/sshd /root/.ssh && chmod 700 /root/.ssh
COPY authorized_keys /root/.ssh/authorized_keys
RUN chmod 600 /root/.ssh/authorized_keys \
 && sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config
CMD ["/usr/sbin/sshd", "-D", "-e"]
EOF
    docker build -q -t agenthaul-test-sshd "${work}" >/dev/null
    hosts="["
    for i in $(seq 1 "${count}"); do
      docker rm -f "agenthaul-test-ssh-${i}" >/dev/null 2>&1 || true
      docker run -d --name "agenthaul-test-ssh-${i}" --label agenthaul-test=1 -p "127.0.0.1:2222${i}:22" agenthaul-test-sshd >/dev/null
      hosts+="{\"host\":\"127.0.0.1\",\"port\":2222${i},\"user\":\"root\",\"identityFile\":\"${work}/id_test\"}"
      [ "${i}" = "${count}" ] || hosts+=","
    done
    echo "${hosts}]" > "${here}/.hosts.json"
    for i in $(seq 1 "${count}"); do
      for _ in $(seq 1 30); do
        ssh -i "${work}/id_test" -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
          -o LogLevel=ERROR -p "2222${i}" root@127.0.0.1 true 2>/dev/null && break
        sleep 1
      done
    done
    echo "${count} SSH test hosts up."
    ;;
  down)
    docker ps -aq --filter label=agenthaul-test=1 | xargs -r docker rm -f >/dev/null
    rm -f "${here}/.hosts.json"
    echo "SSH test hosts removed."
    ;;
  *)
    echo "Usage: $0 up [count] | down" >&2
    exit 2
    ;;
esac
