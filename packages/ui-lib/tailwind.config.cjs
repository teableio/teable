const { join } = require('node:path');
const deepMerge = require('deepmerge');
const shadcnuiConfig = require('./tailwind.shadcnui.config.cjs');

const filePath = join(__dirname, './src/**/*.{js,ts,jsx,tsx}');
const buildFilePath = join(__dirname, './dist/**/*.{js,ts,jsx,tsx}');

// Safari on iPad and iPhone lays 100vh out behind its toolbars, so a `h-screen` page is taller than
// the visible area and its bottom is cut off. The app's global.css sets the variable to the visible
// height, in browsers that know the unit for it.
const screenHeight = { screen: 'var(--teable-screen-height, 100vh)' };

/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [filePath, buildFilePath],
  darkMode: ['class'],
  theme: deepMerge(
    {
      extend: {
        height: screenHeight,
        minHeight: screenHeight,
        maxHeight: screenHeight,
        colors: {
          warning: 'hsl(var(--warning))',
          'warning-foreground': 'hsl(var(--warning-foreground))',
          'border-high': 'hsl(var(--border-high))',
          success: 'hsl(var(--success))',
          'success-foreground': 'hsl(var(--success-foreground))',
          surface: 'hsl(var(--surface))',
        },
      },
    },
    shadcnuiConfig.theme
  ),
  plugins: [...shadcnuiConfig.plugins],
};
