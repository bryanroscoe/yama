"""Physically based renders of phone captures of cards (3D pose, sleeves, foils, rooms, phone optics).

Modules: `geometry` (camera and the bent card sheet), `lighting` (rooms and HDRIs), `materials` (paper,
foils, sleeves), `scene` (tables, piles, fingers, the phone's processing) and `render` (`render_batch` and
the CLI). Nothing is imported here, so the lab's dependency-free checks can import this package without
PyTorch; use `from pbr.render import render_batch`.
"""
