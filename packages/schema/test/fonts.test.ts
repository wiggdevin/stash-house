import { expect, it } from "vitest";
import { chooseFontFiles, FontWeightSchema, fontFileWeight, fontLabelWeight, weightDistance } from "../src";

const file = (weight: string, style: "normal" | "italic" = "normal", variable = false) => ({ label: weight, weight, style, variable });

it("reads a file's weight from the record, then its axis, then its label", () => {
  expect(fontFileWeight({ label: "Regular (Moonlight)", variable: false, weight: "400" })).toBe("400");
  expect(fontFileWeight({ label: "Extra Bold Italic", variable: false })).toBe("800");
  expect(fontFileWeight({ label: "Roman", variable: true }, [{ tag: "wght", min: 300, max: 700 }])).toBe("300 700");
  expect(fontFileWeight({ label: "Roman", variable: true })).toBe("1 1000");
  expect([weightDistance("300 700", 500), weightDistance("300 700", 900), weightDistance("400", 700)]).toEqual([0, 200, 300]);
});

it("ships a regular, a bold, an italic and a medium before the rest", () => {
  const files = [file("900"), file("900", "italic"), file("700"), file("300"), file("500"), file("400", "italic"), file("400")];
  expect(chooseFontFiles(files, 4).map((f) => `${f.weight} ${f.style}`)).toEqual(["400 normal", "700 normal", "400 italic", "500 normal"]);
  expect(chooseFontFiles([file("400"), file("300 700", "italic", true), file("300 700", "normal", true)], 4).map((f) => f.style)).toEqual(["normal", "italic"]);
  expect(chooseFontFiles([file("900")], 4)).toHaveLength(1);
});

it("keeps a style that only has static files, and ships one format per weight", () => {
  const roman = file("300 700", "normal", true), italic = file("400", "italic");
  expect(chooseFontFiles([italic, roman], 4)).toEqual([roman, italic]);
  const of = (weight: string, format: string) => ({ ...file(weight), format });
  expect(chooseFontFiles([of("400", "ttf"), of("400", "woff2"), of("700", "woff2"), of("700", "ttf"), of("900", "woff2")], 4).map((f) => `${f.weight} ${f.format}`)).toEqual(["400 woff2", "700 woff2", "900 woff2"]);
});

it("accepts only real CSS weights and reads the usual ways to write them", () => {
  for (const good of ["1", "400", "300 700"]) expect(FontWeightSchema.safeParse(good).success, good).toBe(true);
  for (const bad of ["0", "9999", "700 300", "bold", "400};body{}", ""]) expect(FontWeightSchema.safeParse(bad).success, bad).toBe(false);
  expect(["Regular (Moonlight)", "Example-Semi-Bold", "Family-700", "Family-700.woff2", "Extra Light"].map(fontLabelWeight)).toEqual([400, 600, 700, 700, 200]);
});
