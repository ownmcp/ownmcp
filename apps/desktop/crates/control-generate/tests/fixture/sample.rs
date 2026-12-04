///`SampleNullableParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct SampleNullableParams {
    #[serde(deserialize_with = "::std::option::Option::deserialize")]
    pub value: ::std::option::Option<::std::string::String>,
}
///`SampleOptionalParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug, Default)]
#[serde(deny_unknown_fields)]
pub struct SampleOptionalParams {
    #[serde(skip_serializing_if = "::std::option::Option::is_none")]
    pub value: ::std::option::Option<::std::string::String>,
}
///`SamplePairParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct SamplePairParams {
    pub pair: (bool, ::std::string::String),
}
///`SampleSharedCause`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct SampleSharedCause(pub ::std::vec::Vec<SampleSharedCauseItem>);
impl ::std::ops::Deref for SampleSharedCause {
    type Target = ::std::vec::Vec<SampleSharedCauseItem>;
    fn deref(&self) -> &::std::vec::Vec<SampleSharedCauseItem> {
        &self.0
    }
}
impl ::std::convert::From<SampleSharedCause> for ::std::vec::Vec<SampleSharedCauseItem> {
    fn from(value: SampleSharedCause) -> Self {
        value.0
    }
}
impl ::std::convert::From<::std::vec::Vec<SampleSharedCauseItem>> for SampleSharedCause {
    fn from(value: ::std::vec::Vec<SampleSharedCauseItem>) -> Self {
        Self(value)
    }
}
///`SampleSharedCauseItem`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", content = "error")]
pub enum SampleSharedCauseItem {
    Fail(SampleSharedCauseItemFail),
}
impl ::std::convert::From<SampleSharedCauseItemFail> for SampleSharedCauseItem {
    fn from(value: SampleSharedCauseItemFail) -> Self {
        Self::Fail(value)
    }
}
///`SampleSharedCauseItemFail`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(tag = "_tag", content = "reason")]
pub enum SampleSharedCauseItemFail {
    SettingRefused(::std::string::String),
}
///`SampleSharedParams`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct SampleSharedParams {
    pub first: Shared,
    pub second: Shared,
}
///`Shared`
#[derive(::serde::Deserialize, ::serde::Serialize, Clone, Debug)]
#[serde(transparent)]
pub struct Shared(pub bool);
impl ::std::ops::Deref for Shared {
    type Target = bool;
    fn deref(&self) -> &bool {
        &self.0
    }
}
impl ::std::convert::From<Shared> for bool {
    fn from(value: Shared) -> Self {
        value.0
    }
}
impl ::std::convert::From<bool> for Shared {
    fn from(value: bool) -> Self {
        Self(value)
    }
}
impl ::std::fmt::Display for Shared {
    fn fmt(&self, f: &mut ::std::fmt::Formatter<'_>) -> ::std::fmt::Result {
        self.0.fmt(f)
    }
}
impl ::std::str::FromStr for Shared {
    type Err = <bool as ::std::str::FromStr>::Err;
    fn from_str(value: &str) -> ::std::result::Result<Self, Self::Err> {
        Ok(Self(value.parse()?))
    }
}
