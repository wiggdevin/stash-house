"use client";
/**
 * The motion surface's closed OpenUI library (make-types spec section 4). One root component, `MotionAudition`, written
 * by the agent after `animate_nodes` or asked for in chat: the presets as looping previews over the frame named in its
 * source. Pinned, the live panel host gives it the frame (MotionContext); in a chat turn with the frame's canvas open,
 * the chat host gives the frame read only, so the previews play (3z BLOCK 4); with no canvas it says where to preview.
 * Registration in the chat and pin hosts is the integrator's (shared files).
 */
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { usePanelErrors } from "@/genui/PanelBoundary";
import { MOTION_PRESET_LABEL } from "@stash/schema";
import { useContext } from "react";
import { PANEL_LABEL } from "../panel-ui";
import { MotionContext } from "./host";
import { AUDITION_PRESETS, MotionAudition as AuditionPart } from "./parts";
import { motionAuditionProps, motionLibraryId } from "./source";

const MotionAudition = defineComponent({
  name: "MotionAudition",
  description: "Two or three motion presets as small looping previews of a motion frame; the person picks one to apply it.",
  props: motionAuditionProps,
  component: function MotionAuditionPanel() {
    const host = useContext(MotionContext);
    return (
      <div data-testid="motion-audition-panel" className="grid gap-2">
        <p className={PANEL_LABEL}>Motion presets</p>
        {host ? (
          <AuditionPart />
        ) : (
          <p className="text-sm text-gray-300" data-testid="motion-audition-offcanvas">
            Open this motion frame to preview {AUDITION_PRESETS.map((p) => MOTION_PRESET_LABEL[p]).join(", ")}.
          </p>
        )}
      </div>
    );
  },
});

const library = createLibrary({ id: motionLibraryId, components: [MotionAudition] });

export default function MotionRenderer({ program, live = false }: { program: string; live?: boolean }) {
  const onError = usePanelErrors();
  return <Renderer library={library} response={program} isStreaming={live} publishObservability={false} onError={onError} />;
}
