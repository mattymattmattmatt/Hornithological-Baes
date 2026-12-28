# Original badge set (kept, not in use)

The medals the app launched with. To switch back, from the repo root:

```
cp tools/badges/v1-original/*.glb tools/badges/v1-original/*.png badges/
python3 tools/badges/small.py
```

Then bump `CACHE_VERSION` in `sw.js`, or phones keep showing the pictures they've saved.
