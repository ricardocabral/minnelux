import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router'
import { createConnectionController } from './connection/controller.ts'
import { useConnection } from './connection/use-connection.ts'
import { authorizeConnection } from './storage/connection.ts'
import { forgetGoogleLogin, rememberGoogleLogin, restoreGoogleLogin } from './storage/remembered-google-login.ts'
import AppView from './ui/App.tsx'

const connection = createConnectionController({
  authorize: authorizeConnection,
  createWorker: () => new Worker(new URL('./library/worker.ts', import.meta.url), { type: 'module' }),
  savedLogin: { remember: rememberGoogleLogin, restore: restoreGoogleLogin, forget: forgetGoogleLogin },
})

function App() {
  const snapshot = useConnection(connection)
  const binding = snapshot.status === 'connected' ? snapshot.binding : undefined
  return <HashRouter><AppView
    key={binding?.id ?? 'connect'}
    client={binding?.client}
    isFixture={binding?.isFixture}
    checkingConnection={snapshot.status === 'checking'}
    onRemoveSavedLogin={snapshot.status === 'remove-saved-login' ? connection.removeSavedLogin : undefined}
    onConnect={connection.connect}
    onCancelConnect={connection.cancelConnect}
    onOpenFixture={import.meta.env.MODE === 'test' ? connection.openFixture : undefined}
    onDisconnect={binding && (() => { void connection.disconnect(binding.id) })}
    connectionNotice={snapshot.notice}
  /></HashRouter>
}

createRoot(document.getElementById('root')!).render(<App />)
void connection.restore()
