"use client";
/**
 * The app surface's closed OpenUI library (make-types spec section 3; integrator W3 c). One root component, `FlowMap`,
 * written by the agent after `make_app_screens` or asked for in chat: the flow's screens as thumbnails. With a host
 * (AppFlowContext) it draws them and a tile frames its screen; without one it says how many screens it names.
 */
import { createLibrary, defineComponent, Renderer } from "@openuidev/react-lang";
import { usePanelErrors } from "@/genui/PanelBoundary";
import { useContext } from "react";
import { PANEL_LABEL } from "../panel-ui";
import { AppFlowContext } from "./host";
import { FlowMap as FlowMapPart } from "./parts";
import { appLibraryId, flowMapProps } from "./source";

const FlowMap = defineComponent({
  name: "FlowMap",
  description: "The screens of an app flow as small thumbnails in flow order; a tile frames its screen on the canvas.",
  props: flowMapProps,
  component: function FlowMapPanel({ props }) {
    const host = useContext(AppFlowContext);
    const n = props.frameIds.length;
    const screens = host?.screens.length ?? 0;
    const links = host ? [...host.links.values()].reduce((a, b) => a + b, 0) : 0;
    return (
      <div data-testid="app-flow-panel" className="grid gap-2">
        <p className={PANEL_LABEL}>{props.title}</p>
        {screens ? (
          <p data-testid="app-flow-summary" className="text-[11px] leading-4 text-[#a3a3a3] tabular-nums">
            {`Flow · ${screens} ${screens === 1 ? "screen" : "screens"} · ${links} ${links === 1 ? "link" : "links"}`}
            {host?.onFocus ? null : " · Read only"}
          </p>
        ) : null}
        {host?.screens.length ? (
          <FlowMapPart screens={host.screens} kids={host.kids} current={host.current} links={host.links} targets={host.targets} onFocus={host.onFocus} />
        ) : (
          <p className="text-sm text-gray-300">{host ? (host.empty ?? "Its screens are no longer on this canvas.") : `${n} ${n === 1 ? "screen" : "screens"}. Open the canvas to see them.`}</p>
        )}
      </div>
    );
  },
});

const library = createLibrary({ id: appLibraryId, components: [FlowMap] });

export default function AppRenderer({ program }: { program: string }) {
  const onError = usePanelErrors();
  return <Renderer library={library} response={program} isStreaming={false} publishObservability={false} onError={onError} />;
}
