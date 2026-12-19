export interface NavTabItem {
  key: string
  title: string
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>
  badgeCount?: number
}

interface ExpandableNavProps {
  tabs: NavTabItem[]
  activeKey: string
  onSelect: (key: string) => void
  className?: string
  trailing?: React.ReactNode
  onDockDragOver?: (event: React.DragEvent<HTMLDivElement>) => void
  onTabDragOver?: (key: string, event: React.DragEvent<HTMLButtonElement>) => void
  onDockDrop?: (event: React.DragEvent<HTMLDivElement>) => void
  dockDropActive?: boolean
  dockPlaceholderIndex?: number | null
  draggableTabKeys?: string[]
  onTabDragStart?: (key: string, event: React.DragEvent<HTMLButtonElement>) => void
  onTabDragEnd?: (key: string, event: React.DragEvent<HTMLButtonElement>) => void
}

export function ExpandableNav({ tabs, activeKey, onSelect, trailing, onDockDragOver, onTabDragOver, onDockDrop, dockDropActive = false, dockPlaceholderIndex = null, draggableTabKeys = [], onTabDragStart, onTabDragEnd }: ExpandableNavProps) {
  return (
    <nav className="expandable-nav" role="navigation" aria-label="Main navigation">
      <div
        className={`expandable-nav-inner${dockDropActive ? " dock-drop-active" : ""}`}
        onDragOver={onDockDragOver}
        onDrop={onDockDrop}
      >
        {tabs.map((tab, index) => {
          const isSelected = activeKey === tab.key
          const Icon = tab.icon
          const isDraggable = draggableTabKeys.includes(tab.key)
          const badgeCount = typeof tab.badgeCount === "number" ? Math.max(0, Math.floor(tab.badgeCount)) : 0
          const showBadge = badgeCount > 0
          const badgeLabel = badgeCount > 99 ? "99+" : String(badgeCount)
          return (
            <div key={tab.key} className="expandable-nav-item-wrap">
              {dockPlaceholderIndex === index ? <span className="expandable-nav-drop-placeholder" aria-hidden="true" /> : null}
              <button
                onClick={() => onSelect(tab.key)}
                draggable={isDraggable}
                onDragStart={isDraggable ? event => onTabDragStart?.(tab.key, event) : undefined}
                onDragOver={isDraggable ? event => onTabDragOver?.(tab.key, event) : undefined}
                onDragEnd={isDraggable ? event => onTabDragEnd?.(tab.key, event) : undefined}
                className={`expandable-nav-btn${isSelected ? " active" : ""}${showBadge ? " has-badge" : ""}${isDraggable ? " is-draggable" : ""}`}
                aria-label={tab.title}
                aria-current={isSelected ? "page" : undefined}
              >
                <Icon size={20} strokeWidth={isSelected ? 2.5 : 2} />
                {showBadge && (
                  <span className="expandable-nav-badge" aria-label={`${badgeCount} notifications`}>
                    {badgeLabel}
                  </span>
                )}
                <span className="expandable-nav-label">{tab.title}</span>
              </button>
            </div>
          )
        })}
        {dockPlaceholderIndex === tabs.length ? <span className="expandable-nav-drop-placeholder" aria-hidden="true" /> : null}
        {trailing ? <div className="expandable-nav-trailing">{trailing}</div> : null}
      </div>
    </nav>
  )
}
