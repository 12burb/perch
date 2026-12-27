# Perch's installer for Windows (task 4.3). One binary, checksum-checked, on your PATH:
#
#   irm https://raw.githubusercontent.com/12burb/perch/main/install.ps1 | iex
#
# Options, as environment variables: PERCH_VERSION, PERCH_INSTALL_DIR, PERCH_REPO,
# PERCH_REQUIRE_SIGNATURE=1, PERCH_ALLOW_UNSIGNED=1 (with cosign here, still install a release that
# published no signature), PERCH_STALL_SECONDS (30), and PERCH_RELEASES_API / PERCH_DOWNLOAD_BASE
# for a mirror.
#
# Nothing is installed that does not match the SHA256SUMS the release published. Those checksums
# are signed by the release workflow (cosign, keyless), and where cosign is on this machine the
# signature has to be there and hold. What passed is run once, beside the perch.exe it is for, and
# only then takes its place: whatever goes wrong before that, a perch that was here still is.
#
# In a block of its own: `iex` runs this in the shell it was typed in, whose variables are not ours.
& {
  $ErrorActionPreference = 'Stop'
  # What a program answers with is looked at here, one by one.
  $PSNativeCommandUseErrorActionPreference = $false

  $repo = if ($env:PERCH_REPO) { $env:PERCH_REPO } else { '12burb/perch' }
  $asset = 'perch-windows-x64.exe'
  $api = if ($env:PERCH_RELEASES_API) { $env:PERCH_RELEASES_API } else { "https://api.github.com/repos/$repo/releases" }
  $stall = if ($env:PERCH_STALL_SECONDS) { $env:PERCH_STALL_SECONDS } else { '30' }

  # Every Windows that Perch runs on has curl.exe, and unlike Invoke-WebRequest it can be told to give
  # up on a download that has stopped. (`curl` alone is another command's alias in Windows PowerShell.)
  $curl = Get-Command curl.exe, curl -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $curl) { throw 'perch: this installer needs curl.exe, which comes with Windows 10 and later' }

  # The way out, as Windows' own download commands have it: curl.exe knows a proxy from the environment
  # only, and looks up whether a certificate was revoked, which cannot be done behind a proxy that
  # makes its own. What is downloaded is held to its checksum either way.
  function Get-Route($url) {
    '--ssl-no-revoke'
    $windows = [System.Net.WebRequest]::DefaultWebProxy
    if (-not $windows -or $env:HTTPS_PROXY -or $env:ALL_PROXY) { return }
    $proxy = $windows.GetProxy($url)
    if ($proxy -and $proxy -ne [uri]$url) { '--proxy', $proxy.AbsoluteUri }
  }

  # The URL into the file, tried again when what went wrong may pass. Returns '' or what went wrong.
  function Get-Download($url, $file) {
    $route = @(Get-Route $url)
    foreach ($attempt in 1..4) {
      $status = & $curl.Source @route -sSL --connect-timeout 15 --speed-limit 1024 --speed-time $stall -o $file -w '%{http_code}' $url
      if ($LASTEXITCODE -eq 0 -and $status -match '^(2|000)') { return '' }
      if ($LASTEXITCODE -eq 23) { return 'it could not be written; is the disk full?' }
      $why = if ($LASTEXITCODE -ne 0) { "the connection failed, curl $LASTEXITCODE" } else { "HTTP $status" }
      if ($LASTEXITCODE -eq 0 -and $status -like '4*' -and $status -notin '408', '429') { return $why }
      if ($attempt -lt 4) {
        Write-Host "perch: $why; trying again"
        Start-Sleep -Seconds $attempt
      }
    }
    return $why
  }

  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ([System.IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  $staged = $null
  try {
    $version = $env:PERCH_VERSION
    if (-not $version) {
      $why = Get-Download "$api/latest" (Join-Path $tmp 'latest')
      if ($why) { throw "perch: could not ask $api/latest for the newest release ($why)" }
      $version = (Get-Content -Raw (Join-Path $tmp 'latest') | ConvertFrom-Json).tag_name
    }
    if (-not $version) { throw 'perch: could not work out the newest release' }
    $downloads = if ($env:PERCH_DOWNLOAD_BASE) { $env:PERCH_DOWNLOAD_BASE } else { "https://github.com/$repo/releases/download" }
    $base = "$downloads/$version"

    $dir = $env:PERCH_INSTALL_DIR
    if (-not $dir) { $dir = Join-Path $env:LOCALAPPDATA 'Perch\bin' }
    $dir = (New-Item -ItemType Directory -Force -Path $dir).FullName
    $target = Join-Path $dir 'perch.exe'
    if (Test-Path $target -PathType Container) { throw "perch: $target is a directory, so perch cannot go there; nothing was installed" }
    $staged = Join-Path $dir ".perch.new.$PID.exe"

    Write-Host "perch: downloading $asset $version"
    $why = Get-Download "$base/$asset" $staged
    if ($why) { throw "perch: could not download $base/$asset ($why); nothing was installed" }
    $sums = Join-Path $tmp 'SHA256SUMS'
    $why = Get-Download "$base/SHA256SUMS" $sums
    if ($why) { throw "perch: could not download the checksums of $version ($why); nothing was installed" }

    # The checksum is the whole point of this script.
    $line = Get-Content $sums | Where-Object { $_ -match "\s\*?$([regex]::Escape($asset))$" } | Select-Object -First 1
    if (-not $line) { throw "perch: SHA256SUMS has no line for $asset" }
    $expected = ($line -split '\s+')[0].ToLower()
    $actual = (Get-FileHash $staged -Algorithm SHA256).Hash.ToLower()
    if ($expected -ne $actual) { throw "perch: $asset does not match the checksum $version published" }

    # And the signature over those checksums, where this machine can check it. A signature that is not
    # there is no better than one that does not hold: whoever can change a file can leave one out.
    $signed = $false
    $cosign = Get-Command cosign -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cosign) {
      $why = Get-Download "$base/SHA256SUMS.sig" "$sums.sig"
      if (-not $why) { $why = Get-Download "$base/SHA256SUMS.pem" "$sums.pem" }
      if (-not $why) {
        $identity = "^https://github\.com/$([regex]::Escape($repo))/\.github/workflows/release\.yml@"
        & $cosign.Source verify-blob `
          --signature "$sums.sig" `
          --certificate "$sums.pem" `
          --certificate-identity-regexp $identity `
          --certificate-oidc-issuer 'https://token.actions.githubusercontent.com' `
          $sums | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "perch: the signature over SHA256SUMS is not $repo's release workflow; nothing was installed" }
        $signed = $true
        Write-Host "perch: the checksums are signed by $repo's release workflow"
      } elseif ($why -ne 'HTTP 404') {
        throw "perch: could not download the signature over the checksums ($why); nothing was installed"
      } elseif ($env:PERCH_ALLOW_UNSIGNED -eq '1') {
        Write-Host "perch: $version published no signature over its checksums; PERCH_ALLOW_UNSIGNED says to go on"
      } else {
        throw "perch: $version published no signature over its checksums; nothing was installed. Every release since v0.3.0 has one; for an older one, PERCH_ALLOW_UNSIGNED=1 goes by the checksum alone"
      }
    } else {
      Write-Host 'perch: the checksum matched; install cosign to check the signature too'
    }
    if ($env:PERCH_REQUIRE_SIGNATURE -eq '1' -and -not $signed) {
      throw 'perch: PERCH_REQUIRE_SIGNATURE is set and the signature could not be checked; nothing was installed'
    }

    # Asked its version before it is anybody's perch, from a directory that is nobody's project.
    Push-Location $dir
    try {
      $said = & $staged --version
      $ran = $LASTEXITCODE
    } catch {
      $said = $_.Exception.Message
      $ran = -1
    } finally {
      Pop-Location
    }
    # Up to v0.3.0 there is no such question, and exit 2 is what an unknown one gets.
    $early = $version -in 'v0.1.0', 'v0.2.0', 'v0.3.0'
    if ($ran -ne 0 -and -not ($early -and $ran -eq 2)) {
      throw "perch: $asset $version does not run on this machine (exit $ran): it needs Windows 10 1809 or later and a CPU with AVX2; nothing was installed. $said"
    }
    if (-not $early -and "$said".Trim() -ne $version.TrimStart('v')) {
      throw "perch: what $version published as $asset says it is $said; nothing was installed"
    }

    # Windows does not replace a program that is running, but it does rename one.
    $aside = "$target.old"
    if (Test-Path $target) {
      Remove-Item -Force $aside -ErrorAction SilentlyContinue
      Move-Item $target $aside
    }
    try {
      Move-Item $staged $target
    } catch {
      if (Test-Path $aside) { Move-Item $aside $target }
      throw
    }
    Remove-Item -Force $aside -ErrorAction SilentlyContinue
    Write-Host "perch: installed $version to $target"
  } finally {
    if ($staged) { Remove-Item -Force $staged -ErrorAction SilentlyContinue }
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }

  # Read and written in the registry: [Environment] would give the user's PATH back with every
  # %VARIABLE% in it replaced by what it is today.
  $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  $path = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $there = $path -split ';' | ForEach-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') }
  if ($there -notcontains $dir.TrimEnd('\')) {
    $kind = if ($path) { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
    $key.SetValue('Path', ((@($path.TrimEnd(';'), $dir) | Where-Object { $_ }) -join ';'), $kind)
    # Removing a variable that is not there changes nothing and tells every program to look again.
    [Environment]::SetEnvironmentVariable('PERCH_INSTALLED', [NullString]::Value, 'User')
    Write-Host "perch: added $dir to your PATH (open a new terminal for it to take)"
  }
  $key.Close()
  Write-Host 'perch: next - perch dev   (laptop mode on this machine)'
}
