"use client";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { MOTION_PRESET_LABEL } from "@stash/schema";
import { useContext } from "react";
import { PANEL_LABEL, PanelRenderer } from "../panel-ui";
import { MotionContext } from "./host";
import { AUDITION_PRESETS, MotionAudition as AuditionPart } from "./parts";
import { motionAuditionProps, motionLibraryId } from "./source";

const MotionAudition = defineComponent({
  name: "MotionAudition", description: "Two or three motion presets as small looping previews of a motion frame; the person picks one to apply it.", props: motionAuditionProps,
  component: function MotionAuditionPanel() {
    const host = useContext(MotionContext);
    return (
      <div data-testid="motion-audition-panel" className="grid gap-2">
        <p className={PANEL_LABEL}>Motion presets</p>
        {host ? <AuditionPart /> : <p className="text-sm text-gray-300" data-testid="motion-audition-offcanvas">Open this motion frame to preview {AUDITION_PRESETS.map((p) => MOTION_PRESET_LABEL[p]).join(", ")}.</p>}
      </div>
    );
  },
});

const library = createLibrary({ id: motionLibraryId, components: [MotionAudition] });
export default function MotionRenderer({ program, live = false }: { program: string; live?: boolean }) { return <PanelRenderer library={library} program={program} live={live} />; }
