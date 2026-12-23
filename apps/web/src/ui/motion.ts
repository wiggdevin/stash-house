// The CSS timing tokens are checked against these Motion transitions in system.test.ts.
const ease = [0.3, 0, 0, 1] as const;
const tween = (duration: number) => ({ duration, ease });
const spring = (stiffness: number, damping: number) => ({ type: "spring", stiffness, damping } as const);
export const transitions = {
  open: tween(0.35), close: tween(0.25), hover: tween(0.18), row: tween(0.15),
  size: spring(96.04, 12.74), rise: spring(158.76, 11.34),
  panelSize: spring(384.16, 25.48), panelRise: spring(635.04, 22.68),
  jump: { duration: 0 },
} as const;

export const transitionFor = (name: keyof typeof transitions, reduced: boolean) =>
  reduced ? transitions.jump : transitions[name];
