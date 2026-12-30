import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { createCaregiverClient } from '../phone'
import App from '../screens/App'
import '../screens/styles.css'
import { reminderHere, standIn, throughHere } from './stand-in'

const root = document.getElementById('root')
if (root === null) throw new Error('index.html is missing #root')

const client = createCaregiverClient({ phone: standIn, fetch: throughHere, thisMachine: true })
createRoot(root).render(
  <StrictMode>
    <App client={client} reminder={reminderHere} />
  </StrictMode>,
)
