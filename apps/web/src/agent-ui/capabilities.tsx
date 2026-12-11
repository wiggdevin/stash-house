"use client";
import {createContext,useContext,useLayoutEffect,type ReactNode} from "react";
import {resetAgentAuthority} from "./store";

export type AgentCapabilities={agent:boolean;generation:boolean;authorityKey:string|null;openActorKey?:string};
const OPEN:AgentCapabilities={agent:true,generation:true,authorityKey:null};
const Capabilities=createContext<AgentCapabilities>(OPEN);
export const useAgentCapabilities=()=>useContext(Capabilities);
let currentAuthority:string|null=null;
export function AgentCapabilityProvider({capabilities,children}:{capabilities:AgentCapabilities;children:ReactNode}){
  useLayoutEffect(()=>{
    if(currentAuthority!==capabilities.authorityKey){
      resetAgentAuthority();
      currentAuthority=capabilities.authorityKey;
    }
  },[capabilities.authorityKey]);
  return <Capabilities.Provider value={capabilities}>{children}</Capabilities.Provider>;
}
