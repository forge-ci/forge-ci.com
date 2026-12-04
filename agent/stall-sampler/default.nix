{
  stdenv,
  gnumake,
  pkg-config,
  llvmPackages,
  linuxHeaders,
  libbpf,
}:
stdenv.mkDerivation {
  pname = "forge-stall-sampler";
  version = "1";
  src = ./.;

  nativeBuildInputs = [ gnumake pkg-config llvmPackages.clang-unwrapped ];
  buildInputs = [ libbpf ];
  makeFlags = [ "BPF_CPPFLAGS=-I${linuxHeaders}/include" ];

  installPhase = ''
    runHook preInstall
    install -Dm755 forge-stall-sampler "$out/bin/forge-stall-sampler"
    install -Dm644 stall.bpf.o "$out/lib/forge-stall-sampler/stall.bpf.o"
    runHook postInstall
  '';
}
