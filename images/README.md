# Contents and licenses of images/

GitHub Actions builds `<name>.erofs` and `<name>.snap` from `<name>/Dockerfile` and `<name>/setup.sh`, and publishes them on GitHub Pages. They are not kept in this repository.

The resulting files are collections of software separate from uksnap itself (MIT), and each part keeps its original license. Every build also writes a list of the contents next to them, as `<name>.packages.md`.

- [fastapi.packages.md](https://uniras.github.io/uksnap/images/fastapi.packages.md)

A `.snap` is the memory of a machine that booted the `.erofs` with unkernel, so it also contains the unkernel kernel (Linux, including BusyBox; GPL-2.0).

Where to get the source code:

- unkernel: https://github.com/pithings/unkernel (the version is in [package.json](../package.json))
- Alpine Linux packages: https://gitlab.alpinelinux.org/alpine/aports (look up the source package and version from the list)
- Python packages: https://pypi.org/ (look up the name and version from the list)
- Python itself (PSF-2.0): https://www.python.org/
