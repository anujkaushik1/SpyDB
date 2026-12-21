import type { ReactNode, SVGProps } from 'react'

// Stroke icons on a 24px grid (Lucide shapes). Size them with CSS.
function Icon({ children, ...props }: SVGProps<SVGSVGElement> & { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
         strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
      {children}
    </svg>
  )
}

// AWS (DynamoDB) on the connect screen.
export const CloudIcon = () => (
  <Icon>
    <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>
  </Icon>
)

export const DatabaseIcon = () => (
  <Icon>
    <ellipse cx="12" cy="5" rx="9" ry="3"/>
    <path d="M3 5V19A9 3 0 0 0 21 19V5"/>
    <path d="M3 12A9 3 0 0 0 21 12"/>
  </Icon>
)

export const CheckIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="10"/>
    <path d="m9 12 2 2 4-4"/>
  </Icon>
)

export const AlertIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="10"/>
    <line x1="12" x2="12" y1="8" y2="12"/>
    <line x1="12" x2="12.01" y1="16" y2="16"/>
  </Icon>
)

export const InfoIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="10"/>
    <line x1="12" x2="12" y1="16" y2="12"/>
    <line x1="12" x2="12.01" y1="8" y2="8"/>
  </Icon>
)

export const EyeIcon = () => (
  <Icon>
    <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/>
    <circle cx="12" cy="12" r="3"/>
  </Icon>
)

export const EyeOffIcon = () => (
  <Icon>
    <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/>
    <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/>
    <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/>
    <path d="m2 2 20 20"/>
  </Icon>
)

export const TableIcon = () => (
  <Icon>
    <path d="M12 3v18"/>
    <rect width="18" height="18" x="3" y="3" rx="2"/>
    <path d="M3 9h18"/>
    <path d="M3 15h18"/>
  </Icon>
)

export const LayersIcon = () => (
  <Icon>
    <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/>
    <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/>
    <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>
  </Icon>
)

export const SearchIcon = () => (
  <Icon>
    <circle cx="11" cy="11" r="8"/>
    <path d="m21 21-4.3-4.3"/>
  </Icon>
)

export const ChevronIcon = () => (
  <Icon>
    <path d="m9 18 6-6-6-6"/>
  </Icon>
)

export const KeyIcon = () => (
  <Icon>
    <path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"/>
    <circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>
  </Icon>
)

// A foreign key column (chain link).
export const LinkIcon = () => (
  <Icon>
    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
  </Icon>
)

// A tunnel's arch: a connection that goes through an SSH server (the sidebar footer).
export const TunnelIcon = () => (
  <Icon>
    <path d="M3 20h18"/>
    <path d="M5 20v-8a7 7 0 0 1 14 0v8"/>
    <path d="M9 20v-7a3 3 0 0 1 6 0v7"/>
  </Icon>
)

// Go to the row a foreign key value points at.
export const ArrowUpRightIcon = () => (
  <Icon>
    <path d="M7 7h10v10"/>
    <path d="M7 17 17 7"/>
  </Icon>
)

// Columns to show (the table tab's Columns button).
export const ColumnsIcon = () => (
  <Icon>
    <rect width="18" height="18" x="3" y="3" rx="2"/>
    <path d="M9 3v18M15 3v18"/>
  </Icon>
)

// Two tables side by side (Compare).
export const CompareIcon = () => (
  <Icon>
    <rect width="8" height="16" x="2.5" y="4" rx="1.5"/>
    <rect width="8" height="16" x="13.5" y="4" rx="1.5"/>
    <path d="M2.5 9h8M13.5 9h8"/>
  </Icon>
)

export const CodeIcon = () => (
  <Icon>
    <polyline points="16 18 22 12 16 6"/>
    <polyline points="8 6 2 12 8 18"/>
  </Icon>
)

// The query history (the rail's History button): a clock.
export const ClockIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="9"/>
    <path d="M12 7v5l3 2"/>
  </Icon>
)

// A paper plane: send a query to SpyDB nearby (nearby/).
export const SendIcon = () => (
  <Icon>
    <path d="M21 3 10.5 13.5"/>
    <path d="M21 3 14.5 21l-4-7.5L3 9.5 21 3z"/>
  </Icon>
)

// A dot with waves: Nearby, the SpyDBs on this network (nearby/).
export const NearbyIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="1.6"/>
    <path d="M8.4 15.6a5 5 0 0 1 0-7.2"/>
    <path d="M15.6 8.4a5 5 0 0 1 0 7.2"/>
    <path d="M5.6 18.4a9 9 0 0 1 0-12.8"/>
    <path d="M18.4 5.6a9 9 0 0 1 0 12.8"/>
  </Icon>
)

// Arrows out to the corners: the ER diagram over the whole window.
export const ExpandIcon = () => (
  <Icon>
    <path d="M15 3h6v6"/>
    <path d="M9 21H3v-6"/>
    <path d="M21 3l-7 7"/>
    <path d="M3 21l7-7"/>
  </Icon>
)

// Arrows in from the corners: back to the normal view.
export const ShrinkIcon = () => (
  <Icon>
    <path d="M4 14h6v6"/>
    <path d="M20 10h-6V4"/>
    <path d="M14 10l7-7"/>
    <path d="M3 21l7-7"/>
  </Icon>
)

// Two sheets: copy (nearby/).
export const CopyIcon = () => (
  <Icon>
    <rect x="9" y="9" width="12" height="12" rx="2"/>
    <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>
  </Icon>
)

// A shield: a server marked Production (MarkPicker.tsx).
export const ShieldIcon = () => (
  <Icon>
    <path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3z"/>
    <path d="M12 8v4"/>
    <path d="M12 15.5h.01"/>
  </Icon>
)

export const PowerIcon = () => (
  <Icon>
    <path d="M12 2v10"/>
    <path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>
  </Icon>
)

export const ActivityIcon = () => (
  <Icon>
    <path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>
  </Icon>
)

export const XIcon = () => (
  <Icon>
    <path d="M18 6 6 18"/>
    <path d="m6 6 12 12"/>
  </Icon>
)

export const PlusIcon = () => (
  <Icon>
    <path d="M5 12h14"/>
    <path d="M12 5v14"/>
  </Icon>
)

export const ArrowUpIcon = () => (
  <Icon>
    <path d="m5 12 7-7 7 7"/>
    <path d="M12 19V5"/>
  </Icon>
)

export const ArrowDownIcon = () => (
  <Icon>
    <path d="M12 5v14"/>
    <path d="m19 12-7 7-7-7"/>
  </Icon>
)

export const ChevronLeftIcon = () => (
  <Icon>
    <path d="m15 18-6-6 6-6"/>
  </Icon>
)

export const ChevronDownIcon = () => (
  <Icon>
    <path d="m6 9 6 6 6-6"/>
  </Icon>
)

export const TickIcon = () => (
  <Icon>
    <path d="M20 6 9 17l-5-5"/>
  </Icon>
)

export const TrashIcon = () => (
  <Icon>
    <path d="M3 6h18"/>
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
  </Icon>
)

export const DownloadIcon = () => (
  <Icon>
    <path d="M12 15V3"/>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
    <path d="m7 10 5 5 5-5"/>
  </Icon>
)

export const UploadIcon = () => (
  <Icon>
    <path d="M12 3v12"/>
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
    <path d="m17 8-5-5-5 5"/>
  </Icon>
)

export const PlayIcon = () => (
  <Icon>
    <polygon points="6 3 20 12 6 21 6 3"/>
  </Icon>
)

export const RefreshIcon = () => (
  <Icon>
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/>
    <path d="M21 3v5h-5"/>
  </Icon>
)

export const Spinner = () => (
  <Icon className="spin">
    <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
  </Icon>
)

export const PencilIcon = () => (
  <Icon>
    <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/>
    <path d="m15 5 4 4"/>
  </Icon>
)

export const PinIcon = () => (
  <Icon>
    <path d="M12 17v5"/>
    <path d="M9 3h6l-1 7 3 3H7l3-3-1-7Z"/>
  </Icon>
)

export const PaletteIcon = () => (
  <Icon>
    <path d="M12 21a9 9 0 1 1 9-9c0 1.9-1.4 3-3 3h-2a2 2 0 0 0-1.5 3.3c.6.7.3 1.7-.6 1.7H12z"/>
    <circle cx="7.5" cy="11" r="1"/><circle cx="11" cy="7" r="1"/><circle cx="16" cy="8.5" r="1"/>
  </Icon>
)
// ⋯: the rail's More menu (New window, Import SQL file…, Copy connection string).
export const MoreIcon = () => (
  <Icon>
    <circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>
  </Icon>
)
export const SunIcon = () => (
  <Icon>
    <circle cx="12" cy="12" r="4"/>
    <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>
  </Icon>
)

export const MoonIcon = () => (
  <Icon>
    <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>
  </Icon>
)

// ----- The databases' marks (filled, on a 24px grid) ---------------------------
// PostgreSQL's elephant and MongoDB's leaf are the marks from simple-icons
// (CC0); DynamoDB's is SpyDB's own drawing of AWS's stacked-disc mark;
// ClickHouse's is its five bars (the simple-icons geometry), the last one short.
function Mark({ children, ...props }: SVGProps<SVGSVGElement> & { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" {...props}>
      {children}
    </svg>
  )
}

export const PostgresLogo = () => (
  <Mark>
    <path d="M23.5594 14.7228a.5269.5269 0 0 0-.0563-.1191c-.139-.2632-.4768-.3418-1.0074-.2321-1.6533.3411-2.2935.1312-2.5256-.0191 1.342-2.0482 2.445-4.522 3.0411-6.8297.2714-1.0507.7982-3.5237.1222-4.7316a1.5641 1.5641 0 0 0-.1509-.235C21.6931.9086 19.8007.0248 17.5099.0005c-1.4947-.0158-2.7705.3461-3.1161.4794a9.449 9.449 0 0 0-.5159-.0816 8.044 8.044 0 0 0-1.3114-.1278c-1.1822-.0184-2.2038.2642-3.0498.8406-.8573-.3211-4.7888-1.645-7.2219.0788C.9359 2.1526.3086 3.8733.4302 6.3043c.0409.818.5069 3.334 1.2423 5.7436.4598 1.5065.9387 2.7019 1.4334 3.582.553.9942 1.1259 1.5933 1.7143 1.7895.4474.1491 1.1327.1441 1.8581-.7279.8012-.9635 1.5903-1.8258 1.9446-2.2069.4351.2355.9064.3625 1.39.3772a.0569.0569 0 0 0 .0004.0041 11.0312 11.0312 0 0 0-.2472.3054c-.3389.4302-.4094.5197-1.5002.7443-.3102.064-1.1344.2339-1.1464.8115-.0025.1224.0329.2309.0919.3268.2269.4231.9216.6097 1.015.6331 1.3345.3335 2.5044.092 3.3714-.6787-.017 2.231.0775 4.4174.3454 5.0874.2212.5529.7618 1.9045 2.4692 1.9043.2505 0 .5263-.0291.8296-.0941 1.7819-.3821 2.5557-1.1696 2.855-2.9059.1503-.8707.4016-2.8753.5388-4.1012.0169-.0703.0357-.1207.057-.1362.0007-.0005.0697-.0471.4272.0307a.3673.3673 0 0 0 .0443.0068l.2539.0223.0149.001c.8468.0384 1.9114-.1426 2.5312-.4308.6438-.2988 1.8057-1.0323 1.5951-1.6698zM2.371 11.8765c-.7435-2.4358-1.1779-4.8851-1.2123-5.5719-.1086-2.1714.4171-3.6829 1.5623-4.4927 1.8367-1.2986 4.8398-.5408 6.108-.13-.0032.0032-.0066.0061-.0098.0094-2.0238 2.044-1.9758 5.536-1.9708 5.7495-.0002.0823.0066.1989.0162.3593.0348.5873.0996 1.6804-.0735 2.9184-.1609 1.1504.1937 2.2764.9728 3.0892.0806.0841.1648.1631.2518.2374-.3468.3714-1.1004 1.1926-1.9025 2.1576-.5677.6825-.9597.5517-1.0886.5087-.3919-.1307-.813-.5871-1.2381-1.3223-.4796-.839-.9635-2.0317-1.4155-3.5126zm6.0072 5.0871c-.1711-.0428-.3271-.1132-.4322-.1772.0889-.0394.2374-.0902.4833-.1409 1.2833-.2641 1.4815-.4506 1.9143-1.0002.0992-.126.2116-.2687.3673-.4426a.3549.3549 0 0 0 .0737-.1298c.1708-.1513.2724-.1099.4369-.0417.156.0646.3078.26.3695.4752.0291.1016.0619.2945-.0452.4444-.9043 1.2658-2.2216 1.2494-3.1676 1.0128zm2.094-3.988-.0525.141c-.133.3566-.2567.6881-.3334 1.003-.6674-.0021-1.3168-.2872-1.8105-.8024-.6279-.6551-.9131-1.5664-.7825-2.5004.1828-1.3079.1153-2.4468.079-3.0586-.005-.0857-.0095-.1607-.0122-.2199.2957-.2621 1.6659-.9962 2.6429-.7724.4459.1022.7176.4057.8305.928.5846 2.7038.0774 3.8307-.3302 4.7363-.084.1866-.1633.3629-.2311.5454zm7.3637 4.5725c-.0169.1768-.0358.376-.0618.5959l-.146.4383a.3547.3547 0 0 0-.0182.1077c-.0059.4747-.054.6489-.115.8693-.0634.2292-.1353.4891-.1794 1.0575-.11 1.4143-.8782 2.2267-2.4172 2.5565-1.5155.3251-1.7843-.4968-2.0212-1.2217a6.5824 6.5824 0 0 0-.0769-.2266c-.2154-.5858-.1911-1.4119-.1574-2.5551.0165-.5612-.0249-1.9013-.3302-2.6462.0044-.2932.0106-.5909.019-.8918a.3529.3529 0 0 0-.0153-.1126 1.4927 1.4927 0 0 0-.0439-.208c-.1226-.4283-.4213-.7866-.7797-.9351-.1424-.059-.4038-.1672-.7178-.0869.067-.276.1831-.5875.309-.9249l.0529-.142c.0595-.16.134-.3257.213-.5012.4265-.9476 1.0106-2.2453.3766-5.1772-.2374-1.0981-1.0304-1.6343-2.2324-1.5098-.7207.0746-1.3799.3654-1.7088.5321a5.6716 5.6716 0 0 0-.1958.1041c.0918-1.1064.4386-3.1741 1.7357-4.4823a4.0306 4.0306 0 0 1 .3033-.276.3532.3532 0 0 0 .1447-.0644c.7524-.5706 1.6945-.8506 2.802-.8325.4091.0067.8017.0339 1.1742.081 1.939.3544 3.2439 1.4468 4.0359 2.3827.8143.9623 1.2552 1.9315 1.4312 2.4543-1.3232-.1346-2.2234.1268-2.6797.779-.9926 1.4189.543 4.1729 1.2811 5.4964.1353.2426.2522.4522.2889.5413.2403.5825.5515.9713.7787 1.2552.0696.087.1372.1714.1885.245-.4008.1155-1.1208.3825-1.0552 1.717-.0123.1563-.0423.4469-.0834.8148-.0461.2077-.0702.4603-.0994.7662zm.8905-1.6211c-.0405-.8316.2691-.9185.5967-1.0105a2.8566 2.8566 0 0 0 .135-.0406 1.202 1.202 0 0 0 .1342.103c.5703.3765 1.5823.4213 3.0068.1344-.2016.1769-.5189.3994-.9533.6011-.4098.1903-1.0957.333-1.7473.3636-.7197.0336-1.0859-.0807-1.1721-.151zm.5695-9.2712c-.0059.3508-.0542.6692-.1054 1.0017-.055.3576-.112.7274-.1264 1.1762-.0142.4368.0404.8909.0932 1.3301.1066.887.216 1.8003-.2075 2.7014a3.5272 3.5272 0 0 1-.1876-.3856c-.0527-.1276-.1669-.3326-.3251-.6162-.6156-1.1041-2.0574-3.6896-1.3193-4.7446.3795-.5427 1.3408-.5661 2.1781-.463zm.2284 7.0137a12.3762 12.3762 0 0 0-.0853-.1074l-.0355-.0444c.7262-1.1995.5842-2.3862.4578-3.4385-.0519-.4318-.1009-.8396-.0885-1.2226.0129-.4061.0666-.7543.1185-1.0911.0639-.415.1288-.8443.1109-1.3505.0134-.0531.0188-.1158.0118-.1902-.0457-.4855-.5999-1.938-1.7294-3.253-.6076-.7073-1.4896-1.4972-2.6889-2.0395.5251-.1066 1.2328-.2035 2.0244-.1859 2.0515.0456 3.6746.8135 4.8242 2.2824a.908.908 0 0 1 .0667.1002c.7231 1.3556-.2762 6.2751-2.9867 10.5405zm-8.8166-6.1162c-.025.1794-.3089.4225-.6211.4225a.5821.5821 0 0 1-.0809-.0056c-.1873-.026-.3765-.144-.5059-.3156-.0458-.0605-.1203-.178-.1055-.2844.0055-.0401.0261-.0985.0925-.1488.1182-.0894.3518-.1226.6096-.0867.3163.0441.6426.1938.6113.4186zm7.9305-.4114c.0111.0792-.049.201-.1531.3102-.0683.0717-.212.1961-.4079.2232a.5456.5456 0 0 1-.075.0052c-.2935 0-.5414-.2344-.5607-.3717-.024-.1765.2641-.3106.5611-.352.297-.0414.6111.0088.6356.1851z"/>
  </Mark>
)

export const MongoLogo = () => (
  <Mark>
    <path d="M17.193 9.555c-1.264-5.58-4.252-7.414-4.573-8.115-.28-.394-.53-.954-.735-1.44-.036.495-.055.685-.523 1.184-.723.566-4.438 3.682-4.74 10.02-.282 5.912 4.27 9.435 4.888 9.884l.07.05A73.49 73.49 0 0111.91 24h.481c.114-1.032.284-2.056.51-3.07.417-.296.604-.463.85-.693a11.342 11.342 0 003.639-8.464c.01-.814-.103-1.662-.197-2.218zm-5.336 8.195s0-8.291.275-8.29c.213 0 .49 10.695.49 10.695-.381-.045-.765-1.76-.765-2.405z"/>
  </Mark>
)

export const DynamoLogo = () => (
  <Mark>
    <path d="M12 2C7.03 2 3.5 3.57 3.5 5.5v13C3.5 20.43 7.03 22 12 22s8.5-1.57 8.5-3.5v-13C20.5 3.57 16.97 2 12 2Zm0 2c4.14 0 6.5 1.2 6.5 1.5S16.14 7 12 7 5.5 5.8 5.5 5.5 7.86 4 12 4Zm6.5 14.5c0 .3-2.36 1.5-6.5 1.5s-6.5-1.2-6.5-1.5v-2.2c1.6.9 3.9 1.45 6.5 1.45s4.9-.55 6.5-1.45v2.2Zm0-4.5c0 .3-2.36 1.5-6.5 1.5S5.5 14.3 5.5 14v-2.2c1.6.9 3.9 1.45 6.5 1.45s4.9-.55 6.5-1.45V14Zm0-4.5c0 .3-2.36 1.5-6.5 1.5S5.5 9.8 5.5 9.5V7.3c1.6.9 3.9 1.45 6.5 1.45s4.9-.55 6.5-1.45v2.2Z"/>
    <path d="M13.6 9.2 10 14.4h2.3l-.9 3.8 3.9-5.6h-2.3l.6-3.4Z" fill="var(--bg, #0e0e10)"/>
  </Mark>
)

// Four full-height bars and a short one at the right, centred.
export const ClickHouseLogo = () => (
  <Mark>
    <rect x="0" y="1.335" width="2.667" height="21.33"/>
    <rect x="5.333" y="1.335" width="2.667" height="21.33"/>
    <rect x="10.667" y="1.335" width="2.667" height="21.33"/>
    <rect x="16" y="1.335" width="2.667" height="21.33"/>
    <rect x="21.333" y="10" width="2.667" height="4"/>
  </Mark>
)

// Visual explain: two steps, an arrow from one to the other.
export const ExplainIcon = () => (
  <Icon>
    <rect x="3" y="4" width="7" height="5" rx="1"/>
    <rect x="14" y="15" width="7" height="5" rx="1"/>
    <path d="M6.5 9v4.5a2 2 0 0 0 2 2H14"/>
  </Icon>
)

// Triggers: what runs when rows change.
export const BoltIcon = () => (
  <Icon>
    <path d="M13 2 4.5 13.5H11L10 22l8.5-11.5H12L13 2z"/>
  </Icon>
)

// The Monitor: a line going up and down over bars.
export const ChartIcon = () => (
  <Icon>
    <path d="M3 3v18h18"/>
    <path d="m7 15 4-5 3 3 5-7"/>
  </Icon>
)

// Redis: three stacked layers (a key-value store's cache), drawn here.
export const RedisLogo = () => (
  <Mark>
    <path d="M12 3 2.5 7.2 12 11.4l9.5-4.2L12 3Z"/>
    <path d="m2.5 11.3 9.5 4.2 9.5-4.2v2L12 17.5l-9.5-4.2v-2Z" opacity=".8"/>
    <path d="m2.5 15.4 9.5 4.2 9.5-4.2v2L12 21.6l-9.5-4.2v-2Z" opacity=".6"/>
  </Mark>
)

// Files (the DuckDB workspace): a sheet with a folded corner over a small
// table grid, drawn here.
export const FilesLogo = () => (
  <Mark>
    <path d="M5 2h9.5L20 7.5V20a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm9 1.6V8h4.4L14 3.6Z"/>
    <path d="M6.5 11h11v8h-11v-8Zm1.4 1.4v2h3.4v-2H7.9Zm4.8 0v2h3.4v-2h-3.4Zm-4.8 3.4v1.8h3.4v-1.8H7.9Zm4.8 0v1.8h3.4v-1.8h-3.4Z" fill="var(--bg, #0e0e10)"/>
  </Mark>
)

// A file in the sidebar (a CSV, Parquet or JSON file opened in the Files workspace).
export const FileIcon = () => (
  <Icon>
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
    <path d="M14 2v6h6"/>
    <path d="M8 13h8M8 17h8"/>
  </Icon>
)

// Open a file or folder: a folder with an arrow up out of it.
export const FolderOpenIcon = () => (
  <Icon>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
    <path d="M12 16v-5M9.5 13.5 12 11l2.5 2.5"/>
  </Icon>
)

// Save: a floppy disk.
export const SaveIcon = () => (
  <Icon>
    <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
    <path d="M17 21v-8H7v8M7 3v5h8"/>
  </Icon>
)

// The ER diagram: three linked boxes.
export const DiagramIcon = () => (
  <Icon>
    <rect x="3" y="3" width="7" height="6" rx="1"/>
    <rect x="14" y="15" width="7" height="6" rx="1"/>
    <rect x="14" y="3" width="7" height="6" rx="1"/>
    <path d="M10 6h4"/>
    <path d="M6.5 9v6a3 3 0 0 0 3 3H14"/>
  </Icon>
)

export const FitIcon = () => (
  <Icon>
    <path d="M8 3H5a2 2 0 0 0-2 2v3"/>
    <path d="M21 8V5a2 2 0 0 0-2-2h-3"/>
    <path d="M3 16v3a2 2 0 0 0 2 2h3"/>
    <path d="M16 21h3a2 2 0 0 0 2-2v-3"/>
  </Icon>
)

export const MinusIcon = () => (
  <Icon>
    <path d="M5 12h14"/>
  </Icon>
)

export const WandIcon = () => (
  <Icon>
    <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72"/>
    <path d="m14 7 3 3"/>
    <path d="M5 6v4"/>
    <path d="M19 14v4"/>
    <path d="M10 2v2"/>
    <path d="M7 8H3"/>
    <path d="M21 16h-4"/>
    <path d="M11 3H9"/>
  </Icon>
)
