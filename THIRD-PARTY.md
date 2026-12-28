# Third-party software

uksnap is built on the following software and services.

- **[unkernel](https://github.com/pithings/unkernel)**: the Linux kernel compiled to WebAssembly. The snapshot feature comes from here too. The SDK is MIT and the kernel is GPL-2.0. It is loaded from jsDelivr and not included in this repository.
- **[unoci](https://github.com/taeold/unoci)**: a WASM converter that turns container images into erofs (MIT), and a service that serves official images (unoci.dev). `build/` loads the converter from jsDelivr, and `tools/` installs it from npm. `tools/build.mjs` also uses unoci to download base images. The boot files written by `tools/build-image.mjs` also come from unoci.
- **[PyScript](https://github.com/pyscript/pyscript)** (Apache-2.0) and **[MicroPython](https://github.com/micropython/micropython)** (MIT): used by `examples/micropython/` and `examples/game/`. They are loaded from pyscript.net and jsDelivr and not included in this repository.
- **[htmx](https://github.com/bigskysoftware/htmx)** (0BSD): used by `examples/php/`. It is loaded from jsDelivr and not included in this repository.

For the contents of the images in `images/`, see [images/README.md](images/README.md).
