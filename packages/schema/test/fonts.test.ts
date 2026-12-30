import { expect, it } from "vitest";
import { chooseFontFiles, fontFileWeight, weightDistance } from "../src";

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
