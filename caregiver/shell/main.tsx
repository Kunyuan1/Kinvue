import { Capacitor, registerPlugin } from '@capacitor/core'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createCaregiverClient } from '../phone'
import App from '../screens/App'
import '../screens/styles.css'
import { fetchThrough, type Native, phoneOf, reminderOf } from './native'

/** The page of the phone's app (KV-327): the client and its screens, over the phone's own code. */
const root = document.getElementById('root')
if (root === null) throw new Error('index.html is missing #root')

const native = registerPlugin<Native>('KinvuePhone')
const client = createCaregiverClient({
  phone: phoneOf(native),
  fetch: fetchThrough(native),
  // A debug build alone, as `RelayRequest.java` has it: said when it is typed, not found out later.
  thisMachine: Capacitor.DEBUG === true,
})
const reminder = reminderOf(native)
createRoot(root).render(
  <StrictMode>
    <App client={client} reminder={reminder} />
  </StrictMode>,
)
