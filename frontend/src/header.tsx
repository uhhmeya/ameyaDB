import type { ReactNode } from 'react'
import { NavLink } from 'react-router-dom'

type HeaderProps = {
    page: 'run' | 'live'
    children?: ReactNode
}

function Header({ page, children }: HeaderProps) {
    return (
        <header className="topbar">
            <p className="wordmark">ameyaDB <span>%</span></p>
            <nav className="tabs" aria-label="pages">
                <NavLink to={page === 'run' ? '/run' : '/debug'}>{page}</NavLink>
            </nav>
            <div className="topbar-actions">{children}</div>
        </header>
    )
}

export default Header
