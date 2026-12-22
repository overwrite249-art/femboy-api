"use client"
import { createContext, useContext } from "react"
import type { ConsoleUser } from "./api.ts"
export const SessionContext = createContext<ConsoleUser | null>(null)
/** Asks the server again who is signed in (after a rename or a top-up). */
export const SessionRefreshContext = createContext<() => void>(() => {})
export const useSession = () => useContext(SessionContext)
export const useSessionRefresh = () => useContext(SessionRefreshContext)
