alter table public.settings drop constraint settings_theme_check;
alter table public.settings add constraint settings_theme_check
  check (theme in ('system', 'graphite', 'steel', 'phosphor', 'warm-night', 'high-contrast', 'dark', 'light', 'amber', 'red', 'oled', 'oled-red'));
