#!/usr/bin/env bash
# Read-only inventory for planning a non-destructive deployment. Run as root:
#   bash scripts/audit-vps.sh

section() {
  printf '\n===== %s =====\n' "$1"
}

section "Identity and OS"
id
hostnamectl 2>/dev/null || {
  hostname
  uname -a
}
cat /etc/os-release

section "Resources"
nproc
free -h
df -hT /
lsblk -o NAME,SIZE,FSTYPE,MOUNTPOINTS

section "Network and listeners"
ip -brief address
ip route
ss -lntup 2>/dev/null || netstat -lntup 2>/dev/null

section "Running services"
systemctl list-units --type=service --state=running --no-pager 2>/dev/null

section "Docker"
if command -v docker >/dev/null 2>&1; then
  docker version
  docker compose version 2>/dev/null || true
  docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}' 2>/dev/null || true
else
  echo "docker is not installed"
fi

section "Nginx"
if command -v nginx >/dev/null 2>&1; then
  nginx -v
  nginx -t 2>&1 || true
  ls -la /etc/nginx/sites-enabled 2>/dev/null || true
  systemctl status nginx --no-pager -l 2>/dev/null | sed -n '1,20p' || true
else
  echo "nginx is not installed"
fi

section "Certbot"
if command -v certbot >/dev/null 2>&1; then
  certbot certificates 2>/dev/null || true
else
  echo "certbot is not installed"
fi

section "Firewall and jail"
if command -v ufw >/dev/null 2>&1; then
  ufw status verbose
else
  echo "ufw is not installed"
fi
if command -v fail2ban-client >/dev/null 2>&1; then
  fail2ban-client status 2>/dev/null || true
else
  echo "fail2ban is not installed"
fi

section "SSH configuration"
if command -v sshd >/dev/null 2>&1; then
  sshd -T 2>/dev/null | grep -E '^(port|permitrootlogin|passwordauthentication|pubkeyauthentication|kbdinteractiveauthentication|x11forwarding|allowusers|allowgroups) ' || true
else
  echo "sshd is not installed"
fi
ls -la /etc/ssh/sshd_config /etc/ssh/sshd_config.d 2>/dev/null || true
for key_file in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do
  if [[ -f "$key_file" ]]; then
    echo "$key_file: $(wc -l < "$key_file") key line(s)"
  fi
done

section "AppArmor"
if command -v aa-status >/dev/null 2>&1; then
  aa-status --enabled && echo "AppArmor enabled" || true
fi

section "Time"
timedatectl 2>/dev/null || date -u
