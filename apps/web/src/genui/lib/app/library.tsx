"use client";
import { createLibrary, defineComponent } from "@openuidev/react-lang";
import { useContext } from "react";
import { PANEL_LABEL, PanelRenderer } from "../panel-ui";
import { AppFlowContext } from "./host";
import { FlowMap as FlowMapPart } from "./parts";
import { appLibraryId, flowMapProps } from "./source";

const FlowMap = defineComponent({
  name: "FlowMap", description: "The screens of an app flow as small thumbnails in flow order; a tile frames its screen on the canvas.", props: flowMapProps,
  component: function FlowMapPanel({ props }) {
    const host = useContext(AppFlowContext), n = props.frameIds.length, screens = host?.screens.length ?? 0;
    const links = host ? [...host.links.values()].reduce((a, b) => a + b, 0) : 0;
    return (
      <div data-testid="app-flow-panel" className="grid gap-stack">
        <p className={PANEL_LABEL}>{props.title}</p>
        {screens > 0 && <p data-testid="app-flow-summary" className="text-xs leading-4 text-muted-foreground tabular-nums">{`Flow · ${screens} ${screens === 1 ? "screen" : "screens"} · ${links} ${links === 1 ? "link" : "links"}`}{!host?.onFocus && " · Read only"}</p>}
        {host?.screens.length ? <FlowMapPart tile={144} screens={host.screens} kids={host.kids} current={host.current} links={host.links} targets={host.targets} onFocus={host.onFocus} />
          : <p className="text-sm text-gray-300">{host ? (host.empty ?? "Its screens are no longer on this canvas.") : `${n} ${n === 1 ? "screen" : "screens"}. Open the canvas to see them.`}</p>}
      </div>
    );
  },
});

const library = createLibrary({ id: appLibraryId, components: [FlowMap] });
export default function AppRenderer({ program }: { program: string }) { return <PanelRenderer library={library} program={program} />; }
