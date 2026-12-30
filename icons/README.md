# Иконки расширения

В папке лежат готовые PNG-иконки, на которые ссылается `manifest.json`:

| Файл | Размер | Где используется |
| --- | --- | --- |
| `icon16.png` | 16×16 | панель расширений, вкладка, `action.default_icon` |
| `icon48.png` | 48×48 | страница управления расширениями, `action.default_icon`, логотип в popup |
| `icon128.png` | 128×128 | установка, Chrome Web Store / Edge Add-ons, карточка расширения |

Иконки сгенерированы скриптом `tools/generate-icons.ps1` (PowerShell 5.1+ и `System.Drawing`, без сторонних зависимостей): синий-фиолетовый градиент, белая стрелка загрузки и лоток.

## Пересоздать иконки

Из корня проекта:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\generate-icons.ps1
```

Скрипт перезапишет `icons/icon16.png`, `icons/icon48.png`, `icons/icon128.png`.

## Заменить своими

Можно просто положить свои PNG с теми же именами и размерами (16×16, 48×48, 128×128, фон желательно прозрачный). Имена файлов и пути в `manifest.json` менять не нужно. Если размеры или имена отличаются — обновите поля `icons` и `action.default_icon` в `manifest.json`.
