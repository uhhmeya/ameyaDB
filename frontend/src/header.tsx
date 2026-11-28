import type { ReactNode } from 'react'
import { NavLink } from 'react-router-dom'

type HeaderProps = {
    children?: ReactNode
}

function Header({ children }: HeaderProps) {
    return (
        <header className="topbar">
            <p className="wordmark">ameyaDB <span>%</span></p>
            <nav className="tabs" aria-label="pages">
                <NavLink to="/run">run</NavLink>
                <NavLink to="/debug">live</NavLink>
                <NavLink to="/compare">compare</NavLink>
            </nav>
            <div className="topbar-actions">{children}</div>
        </header>
    )
}

export default Header
