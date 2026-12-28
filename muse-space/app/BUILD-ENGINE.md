# Engine bundle (rt-engine/)

Relocatable BUILD_BUNDLE build of firebird1919/rawtherapee `dev` @
ed85e6628fdc7a7ef305cb8c32c7075f70111abf (GPL-3.0, invoked unmodified as a
separate tool; no rtengine code is linked into this Space).

Why here: the Space privileged handler's filesystem view cannot see
~/workspace/rawtherapee-spike — production reported "Engine binary not
found" while the binary ran fine on the VM. The bundle therefore lives
inside the Space directory: `rawtherapee-cli` + share data beside it
(DATA_SEARCH_PATH=".", resolved relative to the executable), runtime libs
in `lib/` (LD_LIBRARY_PATH), lensfun db in `lensfun/`.

Rebuild (deps extracted in ~/workspace/rawtherapee-spike/root, see its
BUILD-NOTES.md; recreate the /usr/bin + /usr/share autoconf/automake
symlinks listed there first):

    cd ~/workspace/rawtherapee-spike && source ./build-env.sh
    cmake -S rawtherapee-fork -B build-bundle -G "Unix Makefiles" \
      -DCMAKE_BUILD_TYPE=Release -DCMAKE_PREFIX_PATH=$PWD/root/usr \
      -DCMAKE_BUILD_RPATH='$ORIGIN/lib' -DCMAKE_INSTALL_RPATH='$ORIGIN/lib' \
      -DBUILD_BUNDLE=ON -DWITH_JXL=OFF -DUSE_LIBCANBERRA=OFF \
      -DCACHE_NAME_SUFFIX=5-dev -DPROC_TARGET_NUMBER=0
    cmake --build build-bundle --target rth-cli -j2

Assemble rt-engine/: build-bundle/rtgui/rawtherapee-cli,
install-dev/share/rawtherapee/* beside it, the ldd-needed .so files from
root/usr/lib/x86_64-linux-gnu into lib/ (dereferenced), and
root/usr/share/lensfun into lensfun/.

Verified 2026-12-28: `env -i HOME=... LD_LIBRARY_PATH=rt-engine/lib
rt-engine/rawtherapee-cli -h` prints "RawTherapee, version ed85e66" and a
layered render with the owner's Brighten_More_Plus_Shadow Leica profile
produced output + merged .pp3 sidecar.

Runtime layout note: the Space directory is read-only in the privileged
filesystem view (EROFS verified), so engine HOME and all work files
(inputs, jobs, reference copies) live under the system temp dir
(rawtherapee-batch-editor-home / -work). Originals and reference files are
durable in blob storage; engine copies are restorable from them.
