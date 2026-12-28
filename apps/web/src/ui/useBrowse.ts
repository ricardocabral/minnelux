import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import { createBrowseController } from '../library/browse-controller.ts'
import type { LibraryClient } from '../library/worker-contract.ts'

export function useBrowse(client: LibraryClient) {
  const controller = useMemo(() => createBrowseController(client), [client])
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)

  useLayoutEffect(() => {
    void controller.open()
    return controller.reset
  }, [controller])

  return { controller, ...snapshot }
}
