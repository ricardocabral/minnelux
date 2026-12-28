import { useSyncExternalStore } from 'react'
import type { ConnectionController } from './controller.ts'

export function useConnection(controller: ConnectionController) {
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot)
}
