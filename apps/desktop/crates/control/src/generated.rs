///`AccountInNeed`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct AccountInNeed {
    pub account: ::std::string::String,
    pub link: ::std::string::String,
    pub name: ::std::string::String,
    pub text: ::std::string::String,
    pub title: ::std::string::String,
}
///`AccountsNeedCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct AccountsNeedCause(pub ::std::vec::Vec<AccountsNeedCauseItem>);
impl ::std::ops::Deref for AccountsNeedCause {
    type Target = ::std::vec::Vec<AccountsNeedCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<AccountsNeedCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<AccountsNeedCause> for ::std::vec::Vec<AccountsNeedCauseItem> {
    fn from(value: AccountsNeedCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<AccountsNeedCauseItem>> for AccountsNeedCause {
    fn from(value: ::std::vec::Vec<AccountsNeedCauseItem>) -> Self {
        Self(value)
    }
}
///`AccountsNeedCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum AccountsNeedCauseItem {
    Fail { error: AccountsNeedCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`AccountsNeedCauseItemError`
#[derive(
    ::serde::Deserialize,
    ::serde::Serialize,
    Clone,
    Copy,
    Debug,
    Eq,
    Hash,
    Ord,
    PartialEq,
    PartialOrd
)]
#[serde(deny_unknown_fields)]
pub enum AccountsNeedCauseItemError {}
///`AccountsNeedParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct AccountsNeedParams {
    pub accounts: ::std::vec::Vec<AccountInNeed>,
    pub connected: bool,
}
///`AccountsNeedResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct AccountsNeedResult {
    pub held: i64,
}
///`AssistantArrivedCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct AssistantArrivedCause(pub ::std::vec::Vec<AssistantArrivedCauseItem>);
impl ::std::ops::Deref for AssistantArrivedCause {
    type Target = ::std::vec::Vec<AssistantArrivedCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<AssistantArrivedCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<AssistantArrivedCause>
for ::std::vec::Vec<AssistantArrivedCauseItem> {
    fn from(value: AssistantArrivedCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<AssistantArrivedCauseItem>>
for AssistantArrivedCause {
    fn from(value: ::std::vec::Vec<AssistantArrivedCauseItem>) -> Self {
        Self(value)
    }
}
///`AssistantArrivedCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum AssistantArrivedCauseItem {
    Fail { error: AssistantArrivedCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`AssistantArrivedCauseItemError`
#[derive(
    ::serde::Deserialize,
    ::serde::Serialize,
    Clone,
    Copy,
    Debug,
    Eq,
    Hash,
    Ord,
    PartialEq,
    PartialOrd
)]
#[serde(deny_unknown_fields)]
pub enum AssistantArrivedCauseItemError {}
///`AssistantArrivedParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct AssistantArrivedParams {
    pub assistant: ::std::string::String,
    pub link: ::std::string::String,
    pub text: ::std::string::String,
    pub title: ::std::string::String,
}
///`AssistantArrivedResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct AssistantArrivedResult {
    pub taken: bool,
}
///`AutostartSetCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct AutostartSetCause(pub ::std::vec::Vec<AutostartSetCauseItem>);
impl ::std::ops::Deref for AutostartSetCause {
    type Target = ::std::vec::Vec<AutostartSetCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<AutostartSetCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<AutostartSetCause> for ::std::vec::Vec<AutostartSetCauseItem> {
    fn from(value: AutostartSetCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<AutostartSetCauseItem>> for AutostartSetCause {
    fn from(value: ::std::vec::Vec<AutostartSetCauseItem>) -> Self {
        Self(value)
    }
}
///`AutostartSetCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum AutostartSetCauseItem {
    Fail { error: AutostartSetCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`AutostartSetCauseItemError`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", content = "reason")]
pub enum AutostartSetCauseItemError {
    SettingRefused(::std::string::String),
}
///`AutostartSetParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct AutostartSetParams {
    pub enabled: bool,
}
///`AutostartSetResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct AutostartSetResult {
    pub enabled: bool,
}
///`AutostartShowCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct AutostartShowCause(pub ::std::vec::Vec<AutostartShowCauseItem>);
impl ::std::ops::Deref for AutostartShowCause {
    type Target = ::std::vec::Vec<AutostartShowCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<AutostartShowCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<AutostartShowCause>
for ::std::vec::Vec<AutostartShowCauseItem> {
    fn from(value: AutostartShowCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<AutostartShowCauseItem>>
for AutostartShowCause {
    fn from(value: ::std::vec::Vec<AutostartShowCauseItem>) -> Self {
        Self(value)
    }
}
///`AutostartShowCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum AutostartShowCauseItem {
    Fail { error: AutostartShowCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`AutostartShowCauseItemError`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", content = "reason")]
pub enum AutostartShowCauseItemError {
    SettingRefused(::std::string::String),
}
///`AutostartShowParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct AutostartShowParams {}
///`AutostartShowResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct AutostartShowResult {
    pub enabled: bool,
}
///`EngineBusyCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct EngineBusyCause(pub ::std::vec::Vec<EngineBusyCauseItem>);
impl ::std::ops::Deref for EngineBusyCause {
    type Target = ::std::vec::Vec<EngineBusyCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<EngineBusyCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<EngineBusyCause> for ::std::vec::Vec<EngineBusyCauseItem> {
    fn from(value: EngineBusyCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<EngineBusyCauseItem>> for EngineBusyCause {
    fn from(value: ::std::vec::Vec<EngineBusyCauseItem>) -> Self {
        Self(value)
    }
}
///`EngineBusyCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum EngineBusyCauseItem {
    Fail { error: EngineBusyCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`EngineBusyCauseItemError`
#[derive(
    ::serde::Deserialize,
    ::serde::Serialize,
    Clone,
    Copy,
    Debug,
    Eq,
    Hash,
    Ord,
    PartialEq,
    PartialOrd
)]
#[serde(deny_unknown_fields)]
pub enum EngineBusyCauseItemError {}
///`EngineBusyParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct EngineBusyParams {
    pub busy: bool,
}
///`EngineBusyResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct EngineBusyResult {
    pub held: bool,
}
///`FolderOpenCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct FolderOpenCause(pub ::std::vec::Vec<FolderOpenCauseItem>);
impl ::std::ops::Deref for FolderOpenCause {
    type Target = ::std::vec::Vec<FolderOpenCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<FolderOpenCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<FolderOpenCause> for ::std::vec::Vec<FolderOpenCauseItem> {
    fn from(value: FolderOpenCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<FolderOpenCauseItem>> for FolderOpenCause {
    fn from(value: ::std::vec::Vec<FolderOpenCauseItem>) -> Self {
        Self(value)
    }
}
///`FolderOpenCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum FolderOpenCauseItem {
    Fail { error: FolderOpenCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`FolderOpenCauseItemError`
#[derive(
    ::serde::Deserialize,
    ::serde::Serialize,
    Clone,
    Copy,
    Debug,
    Eq,
    Hash,
    Ord,
    PartialEq,
    PartialOrd
)]
#[serde(deny_unknown_fields)]
pub enum FolderOpenCauseItemError {}
///`FolderOpenParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct FolderOpenParams {
    pub folder: ::std::string::String,
}
///`FolderOpenResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct FolderOpenResult {
    pub result: FolderOpenResultResult,
}
///`FolderOpenResultResult`
#[derive(
    ::serde::Deserialize,
    ::serde::Serialize,
    Clone,
    Copy,
    Debug,
    Eq,
    Hash,
    Ord,
    PartialEq,
    PartialOrd
)]
pub enum FolderOpenResultResult {
    #[serde(rename = "opened")]
    Opened,
    #[serde(rename = "unreachable")]
    Unreachable,
    #[serde(rename = "failed")]
    Failed,
}
impl ::std::fmt::Display for FolderOpenResultResult {
    fn fmt(&self, f: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
        match *self {
            Self::Opened => f.write_str("opened"),
            Self::Unreachable => f.write_str("unreachable"),
            Self::Failed => f.write_str("failed"),
        }
    }
}
impl ::std::str::FromStr for FolderOpenResultResult {
    type Err = self::error::ConversionError;
    fn from_str(
        value: &str,
    ) -> ::std::result::Result<Self, self::error::ConversionError> {
        match value {
            "opened" => Ok(Self::Opened),
            "unreachable" => Ok(Self::Unreachable),
            "failed" => Ok(Self::Failed),
            _ => Err("invalid value".into()),
        }
    }
}
impl ::std::convert::TryFrom<&str> for FolderOpenResultResult {
    type Error = self::error::ConversionError;
    fn try_from(
        value: &str,
    ) -> ::std::result::Result<Self, self::error::ConversionError> {
        value.parse()
    }
}
impl ::std::convert::TryFrom<::std::string::String> for FolderOpenResultResult {
    type Error = self::error::ConversionError;
    fn try_from(
        value: ::std::string::String,
    ) -> ::std::result::Result<Self, self::error::ConversionError> {
        value.parse()
    }
}
///`RegistryRefreshCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct RegistryRefreshCause(pub ::std::vec::Vec<RegistryRefreshCauseItem>);
impl ::std::ops::Deref for RegistryRefreshCause {
    type Target = ::std::vec::Vec<RegistryRefreshCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<RegistryRefreshCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<RegistryRefreshCause>
for ::std::vec::Vec<RegistryRefreshCauseItem> {
    fn from(value: RegistryRefreshCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<RegistryRefreshCauseItem>>
for RegistryRefreshCause {
    fn from(value: ::std::vec::Vec<RegistryRefreshCauseItem>) -> Self {
        Self(value)
    }
}
///`RegistryRefreshCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum RegistryRefreshCauseItem {
    Fail { error: RegistryRefreshCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`RegistryRefreshCauseItemError`
#[derive(
    ::serde::Deserialize,
    ::serde::Serialize,
    Clone,
    Copy,
    Debug,
    Eq,
    Hash,
    Ord,
    PartialEq,
    PartialOrd
)]
#[serde(deny_unknown_fields)]
pub enum RegistryRefreshCauseItemError {}
///`RegistryRefreshParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct RegistryRefreshParams {}
///`RegistryRefreshResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct RegistryRefreshResult(pub RegistryState);
impl ::std::ops::Deref for RegistryRefreshResult {
    type Target = RegistryState;
    fn deref(&self) -> &RegistryState {
        &self.0
    }
}
impl ::std::convert::From<RegistryRefreshResult> for RegistryState {
    fn from(value: RegistryRefreshResult) -> Self {
        value.0
    }
}
impl ::std::convert::From<RegistryState> for RegistryRefreshResult {
    fn from(value: RegistryState) -> Self {
        Self(value)
    }
}
///`RegistryShowCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct RegistryShowCause(pub ::std::vec::Vec<RegistryShowCauseItem>);
impl ::std::ops::Deref for RegistryShowCause {
    type Target = ::std::vec::Vec<RegistryShowCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<RegistryShowCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<RegistryShowCause> for ::std::vec::Vec<RegistryShowCauseItem> {
    fn from(value: RegistryShowCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<RegistryShowCauseItem>> for RegistryShowCause {
    fn from(value: ::std::vec::Vec<RegistryShowCauseItem>) -> Self {
        Self(value)
    }
}
///`RegistryShowCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum RegistryShowCauseItem {
    Fail { error: RegistryShowCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`RegistryShowCauseItemError`
#[derive(
    ::serde::Deserialize,
    ::serde::Serialize,
    Clone,
    Copy,
    Debug,
    Eq,
    Hash,
    Ord,
    PartialEq,
    PartialOrd
)]
#[serde(deny_unknown_fields)]
pub enum RegistryShowCauseItemError {}
///`RegistryShowParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct RegistryShowParams {}
///`RegistryShowResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct RegistryShowResult(pub RegistryState);
impl ::std::ops::Deref for RegistryShowResult {
    type Target = RegistryState;
    fn deref(&self) -> &RegistryState {
        &self.0
    }
}
impl ::std::convert::From<RegistryShowResult> for RegistryState {
    fn from(value: RegistryShowResult) -> Self {
        value.0
    }
}
impl ::std::convert::From<RegistryState> for RegistryShowResult {
    fn from(value: RegistryState) -> Self {
        Self(value)
    }
}
///`RegistryState`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct RegistryState {
    #[serde(
        rename = "checkedAt",
        skip_serializing_if = "::std::option::Option::is_none"
    )]
    pub checked_at: ::std::option::Option<i64>,
    #[serde(skip_serializing_if = "::std::option::Option::is_none")]
    pub failure: ::std::option::Option<RegistryStateFailure>,
    #[serde(skip_serializing_if = "::std::option::Option::is_none")]
    pub file: ::std::option::Option<RegistryStateFile>,
    pub line: i64,
    pub running: bool,
}
///`RegistryStateFailure`
#[derive(
    ::serde::Deserialize,
    ::serde::Serialize,
    Clone,
    Copy,
    Debug,
    Eq,
    Hash,
    Ord,
    PartialEq,
    PartialOrd
)]
pub enum RegistryStateFailure {
    #[serde(rename = "offline")]
    Offline,
    #[serde(rename = "gone")]
    Gone,
    #[serde(rename = "expired")]
    Expired,
    #[serde(rename = "refused")]
    Refused,
    #[serde(rename = "clock")]
    Clock,
    #[serde(rename = "storage")]
    Storage,
}
impl ::std::fmt::Display for RegistryStateFailure {
    fn fmt(&self, f: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
        match *self {
            Self::Offline => f.write_str("offline"),
            Self::Gone => f.write_str("gone"),
            Self::Expired => f.write_str("expired"),
            Self::Refused => f.write_str("refused"),
            Self::Clock => f.write_str("clock"),
            Self::Storage => f.write_str("storage"),
        }
    }
}
impl ::std::str::FromStr for RegistryStateFailure {
    type Err = self::error::ConversionError;
    fn from_str(
        value: &str,
    ) -> ::std::result::Result<Self, self::error::ConversionError> {
        match value {
            "offline" => Ok(Self::Offline),
            "gone" => Ok(Self::Gone),
            "expired" => Ok(Self::Expired),
            "refused" => Ok(Self::Refused),
            "clock" => Ok(Self::Clock),
            "storage" => Ok(Self::Storage),
            _ => Err("invalid value".into()),
        }
    }
}
impl ::std::convert::TryFrom<&str> for RegistryStateFailure {
    type Error = self::error::ConversionError;
    fn try_from(
        value: &str,
    ) -> ::std::result::Result<Self, self::error::ConversionError> {
        value.parse()
    }
}
impl ::std::convert::TryFrom<::std::string::String> for RegistryStateFailure {
    type Error = self::error::ConversionError;
    fn try_from(
        value: ::std::string::String,
    ) -> ::std::result::Result<Self, self::error::ConversionError> {
        value.parse()
    }
}
///`RegistryStateFile`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct RegistryStateFile {
    pub length: i64,
    pub path: ::std::string::String,
    pub sha256: ::std::string::String,
}
///`UpdatesSetCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct UpdatesSetCause(pub ::std::vec::Vec<UpdatesSetCauseItem>);
impl ::std::ops::Deref for UpdatesSetCause {
    type Target = ::std::vec::Vec<UpdatesSetCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<UpdatesSetCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<UpdatesSetCause> for ::std::vec::Vec<UpdatesSetCauseItem> {
    fn from(value: UpdatesSetCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<UpdatesSetCauseItem>> for UpdatesSetCause {
    fn from(value: ::std::vec::Vec<UpdatesSetCauseItem>) -> Self {
        Self(value)
    }
}
///`UpdatesSetCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum UpdatesSetCauseItem {
    Fail { error: UpdatesSetCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`UpdatesSetCauseItemError`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", content = "reason")]
pub enum UpdatesSetCauseItemError {
    SettingRefused(::std::string::String),
}
///`UpdatesSetParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct UpdatesSetParams {
    pub enabled: bool,
}
///`UpdatesSetResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct UpdatesSetResult {
    pub enabled: bool,
}
///`UpdatesShowCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct UpdatesShowCause(pub ::std::vec::Vec<UpdatesShowCauseItem>);
impl ::std::ops::Deref for UpdatesShowCause {
    type Target = ::std::vec::Vec<UpdatesShowCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<UpdatesShowCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<UpdatesShowCause> for ::std::vec::Vec<UpdatesShowCauseItem> {
    fn from(value: UpdatesShowCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<UpdatesShowCauseItem>> for UpdatesShowCause {
    fn from(value: ::std::vec::Vec<UpdatesShowCauseItem>) -> Self {
        Self(value)
    }
}
///`UpdatesShowCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", deny_unknown_fields)]
pub enum UpdatesShowCauseItem {
    Fail { error: UpdatesShowCauseItemError },
    Die { defect: ::serde_json::Value },
    Interrupt {
        #[serde(
            rename = "fiberId",
            deserialize_with = "::std::option::Option::deserialize"
        )]
        fiber_id: ::std::option::Option<f64>,
    },
}
///`UpdatesShowCauseItemError`
#[derive(
    ::serde::Deserialize,
    ::serde::Serialize,
    Clone,
    Copy,
    Debug,
    Eq,
    Hash,
    Ord,
    PartialEq,
    PartialOrd
)]
#[serde(deny_unknown_fields)]
pub enum UpdatesShowCauseItemError {}
///`UpdatesShowParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct UpdatesShowParams {}
///`UpdatesShowResult`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct UpdatesShowResult {
    pub enabled: bool,
}
/// Error types.
pub mod error {
    /// Error from a `TryFrom` or `FromStr` implementation.
    pub struct ConversionError(::std::borrow::Cow<'static, str>);
    impl ::std::error::Error for ConversionError {}
    impl ::std::fmt::Display for ConversionError {
        fn fmt(
            &self,
            f: &mut ::std::fmt::Formatter<'_>,
        ) -> Result<(), ::std::fmt::Error> {
            ::std::fmt::Display::fmt(&self.0, f)
        }
    }
    impl ::std::fmt::Debug for ConversionError {
        fn fmt(
            &self,
            f: &mut ::std::fmt::Formatter<'_>,
        ) -> Result<(), ::std::fmt::Error> {
            ::std::fmt::Debug::fmt(&self.0, f)
        }
    }
    impl From<&'static str> for ConversionError {
        fn from(value: &'static str) -> Self {
            Self(value.into())
        }
    }
    impl From<String> for ConversionError {
        fn from(value: String) -> Self {
            Self(value.into())
        }
    }
}
