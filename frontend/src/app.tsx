import { BrowserRouter, Routes, Route } from 'react-router-dom'
import { useRelay } from './hooks/useRelay.tsx'
import Landing from './pages/landing.tsx'
import Run from './pages/run.tsx'
import Debug from './pages/debug.tsx'

function App() {
    const { connected, status, recording, sendMsg, openSavedRun } = useRelay()

    return (
        <BrowserRouter>
            <Routes>
                <Route path="/" element={<Landing connected={connected} openSavedRun={openSavedRun} />} />
                <Route path="/run" element={<Run connected={connected} sendMsg={sendMsg} status={status} />} />
                <Route path="/debug" element={<Debug recording={recording} status={status} sendMsg={sendMsg} />} />
            </Routes>
        </BrowserRouter>
    )
}

export default App
