use framework "Foundation"
use scripting additions

on run argv
  set specPath to item 1 of argv
  set rawData to current application's NSData's dataWithContentsOfFile:specPath
  if rawData is missing value then error "Unable to read metadata batch file"
  set parsed to current application's NSJSONSerialization's JSONObjectWithData:rawData options:0 |error|:(missing value)
  if parsed is missing value then error "Invalid metadata batch JSON"
  set itemCount to (parsed's |count|()) as integer
  set updatedCount to 0
  set skippedCount to 0
  tell application "Photos"
    repeat with idx from 0 to (itemCount - 1)
      set entry to (parsed's objectAtIndex:idx)
      set assetId to (entry's objectForKey:"id") as text
      set targetItem to media item id assetId
      set didChange to false
      set rawTitle to (entry's objectForKey:"title")
      if rawTitle is not missing value and (rawTitle is not equal to (current application's NSNull's |null|())) then
        set newTitle to rawTitle as text
        set curTitle to name of targetItem
        if curTitle is missing value or (curTitle as text) is not newTitle then
          set name of targetItem to newTitle
          set didChange to true
        end if
      end if
      set rawDesc to (entry's objectForKey:"description")
      if rawDesc is not missing value and (rawDesc is not equal to (current application's NSNull's |null|())) then
        set newDesc to rawDesc as text
        set curDesc to description of targetItem
        if curDesc is missing value or (curDesc as text) is not newDesc then
          set description of targetItem to newDesc
          set didChange to true
        end if
      end if
      set rawKeywords to (entry's objectForKey:"keywords")
      if rawKeywords is not missing value and (rawKeywords is not equal to (current application's NSNull's |null|())) then
        set kwCount to (rawKeywords's |count|()) as integer
        if kwCount > 0 then
          set existingList to keywords of targetItem
          if existingList is missing value then set existingList to {}
          set kwChanged to false
          repeat with kIdx from 0 to (kwCount - 1)
            set kw to (rawKeywords's objectAtIndex:kIdx) as text
            if existingList does not contain kw then
              set end of existingList to kw
              set kwChanged to true
            end if
          end repeat
          if kwChanged then
            set keywords of targetItem to existingList
            set didChange to true
          end if
        end if
      end if
      if didChange then
        set updatedCount to updatedCount + 1
      else
        set skippedCount to skippedCount + 1
      end if
    end repeat
  end tell
  return (updatedCount as text) & "," & (skippedCount as text)
end run
