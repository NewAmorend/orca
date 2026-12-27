$ErrorActionPreference = 'Stop'; $PSNativeCommandUseErrorActionPreference = $false; $env:WSL_UTF8 = '1'
function Wsl { & wsl.exe @args; if ($LASTEXITCODE -ne 0) { throw "wsl $args failed: $LASTEXITCODE" } }
$rootfs = Join-Path $env:RUNNER_TEMP 'noble-rootfs.tar.gz'
Invoke-WebRequest 'https://releases.ubuntu.com/24.04.4/ubuntu-24.04.4-wsl-amd64.wsl' -OutFile $rootfs
if ((Get-FileHash $rootfs -Algorithm SHA256).Hash.ToLowerInvariant() -ne '9b2f7730dc68227dd04a9f3e5eab86ad85caf556b8606ad94f1f29ff5c4fd3f5') { throw 'Ubuntu rootfs checksum mismatch' }
Wsl --update --web-download
Wsl --version
Wsl --import Ubuntu (Join-Path $env:RUNNER_TEMP 'orca-wsl-ubuntu') $rootfs --version 2
$trial = (& wsl.exe -d Ubuntu -u root --exec wslpath -a ($PSScriptRoot -replace '\\', '/')).Trim()
Wsl -d Ubuntu -u root --exec bash "$trial/setup-guest.sh" $trial
Wsl --terminate Ubuntu
Wsl -d Ubuntu --exec bash -lc 'whoami; uname -r; python3 --version; git --version; ls -la ~; cat /etc/wsl.conf'
Wsl -l -v
