#!/bin/bash
set -e; t=$1; apt-get update -q; apt-get install -y -q git python3 curl xz-utils procps > /dev/null
id tester 2>/dev/null || useradd -m -s /bin/bash tester
printf '[boot]\nsystemd=true\n[user]\ndefault=tester\n' > /etc/wsl.conf
h=/home/tester; tr -d '\r' < $t/rec.py > $h/rec.py; { tr -d '\r' < $t/bashrc-head; cat $h/.bashrc; } > /tmp/b; cp /tmp/b $h/.bashrc; mkdir -p $h/rec $h/repo
chown -R tester:tester $h
su tester -c 'git config --global user.name T; git config --global user.email t@test.local; git config --global init.defaultBranch main; cd ~/repo; git init -q; echo x > a; git add -A; git commit -qm init'
