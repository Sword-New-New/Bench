"use client"

import { createContext, useContext } from "react"
import type { ProjectDraft } from "@/components/room/draft"

export const ProjectContext = createContext<ProjectDraft | null>(null)
export const useProjectDraft = () => useContext(ProjectContext)
export const useProjectId = () => useProjectDraft()?.project ?? null
