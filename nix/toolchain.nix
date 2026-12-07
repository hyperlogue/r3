# CI and Nix share the toolchain manifest. npm archive hashes come from its lock.
{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  bun,
}: let
  manifest = builtins.fromJSON (builtins.readFile ../toolchain/package.json);
  lock = builtins.fromJSON (builtins.readFile ../toolchain/package-lock.json);
  platform =
    {
      x86_64-linux = "linux-x64";
      aarch64-linux = "linux-arm64";
      x86_64-darwin = "darwin-x64";
      aarch64-darwin = "darwin-arm64";
    }.${
      stdenvNoCC.hostPlatform.system
    };
  source = name: let
    package = lock.packages."node_modules/${name}";
  in
    assert lib.assertMsg (lock.packages."".devDependencies == manifest.devDependencies)
    "Run npm install --package-lock-only in toolchain after changing its pins.";
      fetchurl {
        url = package.resolved;
        hash = package.integrity;
      };
  # Install only Node, so its bundled npm cannot shadow the shared npm pin.
  node = stdenvNoCC.mkDerivation (finalAttrs: {
    pname = "node";
    version = manifest.engines.node;
    src = fetchurl {
      url = "https://nodejs.org/dist/v${finalAttrs.version}/node-v${finalAttrs.version}-${platform}.tar.xz";
      # From SHASUMS256.txt in the same Node release directory.
      hash =
        {
          darwin-arm64 = "sha256-H1rAdb5QvtR4DqO+GaAH/alepNUn0o120Lkd5H2RURU=";
          darwin-x64 = "sha256-aWVXj9gj5ywbU4f1q4TLJTaPiG4C64d55vD85rkcJ7c=";
          linux-arm64 = "sha256-6xh4N6IjDUBHFhrAvgCFhOFrRvcm6clJDuNdxrF9m6g=";
          linux-x64 = "sha256-SMwOIeBIeQ5UwM9XScJyUAUxPWUmUcQLeiH+uWl6r3U=";
        }.${
          platform
        };
    };
    nativeBuildInputs = lib.optional stdenvNoCC.hostPlatform.isLinux autoPatchelfHook;
    buildInputs = lib.optional stdenvNoCC.hostPlatform.isLinux stdenv.cc.cc.lib;
    dontConfigure = true;
    dontBuild = true;
    dontStrip = true;
    installPhase = ''
      runHook preInstall
      install -Dm755 bin/node "$out/bin/node"
      runHook postInstall
    '';
    meta.mainProgram = "node";
  });
in {
  bun = bun.overrideAttrs (_: {
    version = manifest.devDependencies.bun;
    src = source "@oven/bun-${lib.replaceStrings ["arm64"] ["aarch64"] platform}";
    sourceRoot = "package";
    installPhase = ''
      runHook preInstall
      install -Dm755 bin/bun "$out/bin/bun"
      ln -s bun "$out/bin/bunx"
      runHook postInstall
    '';
  });
  biome = stdenvNoCC.mkDerivation {
    pname = "biome";
    version = manifest.devDependencies."@biomejs/biome";
    src = source "@biomejs/cli-${platform}";
    nativeBuildInputs = lib.optionals stdenvNoCC.hostPlatform.isLinux [autoPatchelfHook];
    buildInputs = lib.optionals stdenvNoCC.hostPlatform.isLinux [stdenv.cc.cc.lib];
    dontConfigure = true;
    dontBuild = true;
    installPhase = ''
      runHook preInstall
      install -Dm755 biome "$out/bin/biome"
      runHook postInstall
    '';
    meta.mainProgram = "biome";
  };
  inherit node;
  npm = stdenvNoCC.mkDerivation {
    pname = "npm";
    version = manifest.devDependencies.npm;
    src = source "npm";
    nativeBuildInputs = [makeWrapper];
    dontConfigure = true;
    dontBuild = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/lib/npm"
      cp -r . "$out/lib/npm/"
      makeWrapper ${node}/bin/node "$out/bin/npm" --add-flags "$out/lib/npm/bin/npm-cli.js"
      makeWrapper ${node}/bin/node "$out/bin/npx" --add-flags "$out/lib/npm/bin/npx-cli.js"
      runHook postInstall
    '';
    meta.mainProgram = "npm";
  };
}
