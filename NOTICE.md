# Third-party software

The MIT license in this repository covers the Omarchy Canvas integration.

The deployed site includes the Unkernel SDK, WebAssembly Linux kernel, and graphics runtime. Their upstream license texts and third-party notices ship in `vendor/unkernel/` on the site. The lockfile identifies the exact npm release. [Unkernel source and build instructions](https://github.com/pithings/unkernel/tree/3b71fa5)

The guest comes from the official Omarchy 4.5.0 ARM64 installer. The guest packages, fonts, artwork, and applications retain their respective licenses. The full root filesystem includes the distribution's package metadata and license files. The image builder records the installer checksum and the checksums for the conversion tools. [Omarchy](https://github.com/basecamp/omarchy) · [Installer source](https://iso.omarchy.org/omarchy-4.5.0-aarch64.iso)

Omarchy Canvas is an independent project.
