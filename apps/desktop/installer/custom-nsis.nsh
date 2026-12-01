!include "nsDialogs.nsh"
!include "LogicLib.nsh"

!ifndef BUILD_UNINSTALLER
  Var LuxTaxDialog
  Var ChkOcr
  Var ChkLmStudio
  Var OptInstallOcr
  Var OptEnableLmStudio

  !macro customInit
    StrCpy $OptInstallOcr "1"
    StrCpy $OptEnableLmStudio "1"
  !macroend

  !macro customPageAfterChangeDir
    Page custom LuxTaxComponentsPageCreate LuxTaxComponentsPageLeave
  !macroend

  Function LuxTaxComponentsPageCreate
    nsDialogs::Create 1018
    Pop $LuxTaxDialog
    ${If} $LuxTaxDialog == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 0 100% 28u "Choose local components for Lux-Tax. Account type (Admin / Taxpayer / Joint Household), PostgreSQL seeding, and selected AI models will be configured right after installation."
    Pop $0

    ${NSD_CreateCheckbox} 0 34u 100% 14u "Lux-Tax Core Desktop App & Embedded PostgreSQL Database (Required)"
    Pop $0
    ${NSD_Check} $0
    EnableWindow $0 0

    ${NSD_CreateCheckbox} 0 54u 100% 14u "Offline Document OCR — Tesseract (French, English, German — no cloud upload)"
    Pop $ChkOcr
    ${If} $OptInstallOcr == "1"
      ${NSD_Check} $ChkOcr
    ${EndIf}

    ${NSD_CreateCheckbox} 0 74u 100% 24u "Enable Local AI Document Vision via LM Studio (Auto-install LM Studio, download required GGUF models, and configure routes during setup)"
    Pop $ChkLmStudio
    ${If} $OptEnableLmStudio == "1"
      ${NSD_Check} $ChkLmStudio
    ${EndIf}

    ${NSD_CreateLabel} 0 106u 100% 28u "Note: Core Lux-Tax + PostgreSQL + Tesseract OCR work 100% offline. Keeping LM Studio checked requires an internet connection during setup to download LM Studio and the selected GGUF model (~3.3-9.6 GB)."
    Pop $0

    nsDialogs::Show
  FunctionEnd

  Function LuxTaxComponentsPageLeave
    ${NSD_GetState} $ChkOcr $OptInstallOcr
    ${NSD_GetState} $ChkLmStudio $OptEnableLmStudio
  FunctionEnd

  !macro customInstall
    ; If user unchecked offline Tesseract OCR, remove optional bundled tesseract folder
    ${If} $OptInstallOcr != "1"
      RMDir /r "$INSTDIR\resources\tesseract"
    ${EndIf}

    StrCpy $R1 "false"
    ${If} $OptInstallOcr == "1"
      StrCpy $R1 "true"
    ${EndIf}

    StrCpy $R2 "false"
    ${If} $OptEnableLmStudio == "1"
      StrCpy $R2 "true"
    ${EndIf}

    ; Always write choices into $INSTDIR\resources\install-choices.json so per-machine
    ; (All Users) installs never lose the user's selections across UAC elevation.
    FileOpen $R0 "$INSTDIR\resources\install-choices.json" w
    FileWrite $R0 '{"installTesseract": $R1, "enableLmStudio": $R2, "installerRunId": "${VERSION}"}$\r$\n'
    FileClose $R0

    ; Also write into the current user's %LOCALAPPDATA%\Lux-Tax\config\install-choices.json
    ; explicitly under current-user shell context (not ProgramData).
    SetShellVarContext current
    CreateDirectory "$LOCALAPPDATA\Lux-Tax"
    CreateDirectory "$LOCALAPPDATA\Lux-Tax\config"
    FileOpen $R0 "$LOCALAPPDATA\Lux-Tax\config\install-choices.json" w
    FileWrite $R0 '{"installTesseract": $R1, "enableLmStudio": $R2, "installerRunId": "${VERSION}"}$\r$\n'
    FileClose $R0
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  !macroend
!endif

!macro customUnInstall
  ${IfNot} ${isUpdated}
    MessageBox MB_YESNO|MB_ICONQUESTION "Do you want to KEEP your local Lux-Tax database, uploaded documents, and tax returns in $LOCALAPPDATA\Lux-Tax?$\r$\n$\r$\nSelect YES to keep your tax records (recommended), or NO to permanently delete all local tax data." IDYES keep_tax_data
      SetShellVarContext current
      RMDir /r "$LOCALAPPDATA\Lux-Tax"
      ${If} $installMode == "all"
        SetShellVarContext all
      ${EndIf}
    keep_tax_data:
  ${EndIf}
!macroend
