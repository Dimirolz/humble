import ExpandIcon from '../../assets/expand.svg?react';

export const ShowMoreButton = () => {
  return (
    <button className="w-7 h-7 flex justify-center hover:text-[#4CC9F0] items-center group">
      <ExpandIcon className="transition-all group-hover:scale-125" />
    </button>
  )
}

