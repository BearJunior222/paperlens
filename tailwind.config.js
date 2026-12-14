/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/renderer/index.html', './src/renderer/src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: [
          '-apple-system',
          'BlinkMacSystemFont',
          '"SF Pro Text"',
          '"SF Pro Display"',
          '"PingFang SC"',
          '"Segoe UI Variable"',
          '"Microsoft YaHei"',
          'system-ui',
          'sans-serif'
        ],
        mono: [
          '"SF Mono"',
          'ui-monospace',
          '"Cascadia Code"',
          '"JetBrains Mono"',
          'Consolas',
          'monospace'
        ]
      },
      colors: {
        apple: {
          window: 'rgb(var(--bg-window-rgb) / <alpha-value>)',
          sidebar: 'var(--bg-sidebar)',
          'sidebar-opaque': 'var(--bg-sidebar-opaque)',
          content: 'var(--bg-content)',
          elevated: 'var(--bg-elevated)',
          secondary: 'rgb(var(--bg-secondary-rgb) / <alpha-value>)',
          tertiary: 'var(--bg-tertiary)',
          underpage: 'var(--bg-underpage)',
          hover: 'var(--fill-quaternary)',
          'fill-tertiary': 'var(--fill-tertiary)',
          'fill-secondary': 'var(--fill-secondary)',
          active: 'var(--fill-active)',
          primary: 'var(--label-primary)',
          'label-secondary': 'var(--label-secondary)',
          'label-tertiary': 'var(--label-tertiary)',
          separator: 'var(--separator)',
          'separator-strong': 'var(--separator-strong)',
          accent: 'rgb(var(--accent-rgb) / <alpha-value>)',
          'accent-hover': 'var(--accent-hover)',
          'accent-text': 'var(--accent-text)',
          'accent-soft': 'var(--accent-soft)',
          danger: 'rgb(var(--signal-destructive-rgb) / <alpha-value>)',
          'danger-fill': 'var(--signal-destructive-fill)',
          'danger-soft': 'var(--signal-destructive-soft)',
          success: 'rgb(var(--signal-success-rgb) / <alpha-value>)',
          'success-fill': 'var(--signal-success-fill)',
          'success-soft': 'var(--signal-success-soft)',
          warning: 'var(--signal-warning)',
          'warning-soft': 'var(--signal-warning-soft)',
          switch: 'var(--switch-on)',
          'switch-off': 'var(--switch-off)'
        },
        ink: {
          50: '#f5f5f7',
          100: '#f2f2f7',
          200: '#e5e5ea',
          300: '#d1d1d6',
          400: '#8e8e93',
          500: '#6e6e73',
          600: '#515154',
          700: '#3a3a3c',
          800: '#2c2c2e',
          900: '#1d1d1f'
        }
      },
      boxShadow: {
        'apple-sm': '0 1px 2px rgba(0, 0, 0, 0.05), 0 0 0 0.5px var(--separator)',
        'apple-card': '0 2px 8px rgba(0, 0, 0, 0.045), 0 10px 26px rgba(0, 0, 0, 0.04), 0 0 0 0.5px var(--separator)',
        'apple-md': '0 8px 24px rgba(0, 0, 0, 0.09), 0 0 0 0.5px var(--separator)',
        'apple-lg': '0 22px 58px rgba(0, 0, 0, 0.2), 0 2px 10px rgba(0, 0, 0, 0.06), 0 0 0 0.5px var(--glass-border)',
        'apple-glass':
          '0 10px 30px rgba(0, 0, 0, 0.11), 0 1px 3px rgba(0, 0, 0, 0.06), inset 0 0.5px 0 var(--glass-highlight)'
      }
    }
  },
  plugins: []
}
