# Icon font for site builds

`ios-icons.woff2` is Framework7 Icons 5.0.5 (npm `framework7-icons`, `fonts/Framework7Icons-Regular.woff2`, byte-identical),
MIT, see `LICENSE`. sha256 `a42aa071915d1b8f135ee790f6dae197b115f39f858e19da41a5a9eca3efd6f4`.

A page that uses the class `ios-icon` gets the font: `<i class="ios-icon text-[22px]">house_fill</i>`. The words inside are a
ligature, so they show as one glyph. `names.ts` lists every ligature in the file; the builder warns about any other name.
A site that never uses the class gets neither the file nor any CSS. To replace the font, update the file, the hash in
`index.ts` and this page, and regenerate `names.ts` from the font's ligature table.
