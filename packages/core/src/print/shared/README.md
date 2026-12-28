# Shared with Card Maker

Bryan's Card Maker (holiday cards, same printer and cutter) uses these files exactly as they are
here: how a calibration sheet's readings become back settings, how a cut test sheet's readings
become a Cut offset (with the turn and stretch an offset can't fix, and the paper-edge gauges),
and the Silhouette Studio file.

- Change them here, never in Card Maker. They import nothing outside this folder.
- After the change merges, run `npm run sync:print` in Card Maker and merge the result there.
- What only one app needs (page layouts, sheet drawing, which settings a Studio file supports) stays out.
