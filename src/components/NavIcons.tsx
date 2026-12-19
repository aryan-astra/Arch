type IconProps = { size?: number | string; strokeWidth?: number }

function icon(path: string) {
  return function Symbol({ size = 20, strokeWidth = 2 }: IconProps) {
    return (
      <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth={strokeWidth}>
        <path d={path} />
      </svg>
    )
  }
}

export const Home = icon('M3 10 12 3l9 7v10H15v-7H9v7H3Z')
export const BarChart2 = icon('M5 19v-6m7 6V4m7 15V9')
export const Clock3 = icon('M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l4 2')
export const CalendarDays = icon('M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2M7 3v4m10-4v4M3 10h18M8 14h.1m4 0h.1m4 0h.1M8 17h.1m4 0h.1')
export const TrendingUp = icon('M3 18l7-7 4 4 7-9m-6 0h6v6')
export const User = icon('M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M5 21v-2q0-5 7-5t7 5v2')
export const UtensilsCrossed = icon('M4 3v6q0 3 4 3t4-3V3M8 3v18M20 3v18m0-18q-5 3-4 11h4')
export const Users = icon('M13 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0M3 20q0-6 6.5-6t6.5 6M16 5q5 3 0 6m2 4q3 1 3 5')
export const BookOpen = icon('M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5Q16 3 12 6v14')
export const Globe = icon('M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M3 12h18M12 3q-8 9 0 18 8-9 0-18')
